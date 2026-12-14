package request

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// CanonicalJSON is the canonical form of value: the output of encoding/json with HTML escaping off, so "<", ">" and
// "&" stay as they are, and with no trailing newline. Both request versions and the audit lines use it.
func CanonicalJSON(value any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(value); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// quoteJSON is text as a JSON string in the canonical form. A string always encodes.
func quoteJSON(text string) string {
	quoted, _ := CanonicalJSON(text) // a string always encodes
	return string(quoted)
}

// requestTooLongError is the refusal of a canonical request of more than MaxRequestBytes. Size is its length.
type requestTooLongError struct {
	Size int
}

func (tooLong *requestTooLongError) Error() string {
	return fmt.Sprintf("request is longer than %d bytes", MaxRequestBytes)
}

// limitRequest refuses canonical request bytes of more than MaxRequestBytes.
func limitRequest(encoded []byte) error {
	if len(encoded) > MaxRequestBytes {
		return &requestTooLongError{Size: len(encoded)}
	}
	return nil
}

// TooLongText is the text that request mode prints for a command whose request is too long.
func TooLongText(err error) error {
	var tooLong *requestTooLongError
	if errors.As(err, &tooLong) {
		return fmt.Errorf("the command is too long: the request is %d bytes, the limit is %d", tooLong.Size, MaxRequestBytes)
	}
	return err
}

// decodeCanonical parses raw as a T and accepts it only when encode gives raw back byte for byte. Unknown keys are
// refused.
func decodeCanonical[T any](raw []byte, encode func(T) ([]byte, error)) (T, error) {
	var value, zero T
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&value); err != nil {
		return zero, err
	}
	again, err := encode(value)
	if err != nil {
		return zero, err
	}
	if !bytes.Equal(again, raw) {
		return zero, errors.New("request is not in canonical form")
	}
	return value, nil
}

// Header holds the fields that both request versions have. It is not embedded in the request types, because
// embedding would change the order of the JSON keys.
type Header struct {
	V     int
	Node  string
	User  string
	Runas string
	Rand  string
	Exp   int64
}

// Approvable is a request of either version: the ticket checks and the approval core read it through this.
type Approvable interface {
	Header() Header
	Validate(now time.Time) error
	AuditLine(subject string) string
}

// validateRandAndExpiry holds the checks at the end of Validate that both versions share: rand is 16 bytes in
// base64url, and exp is in the future and at most MaxLifetime seconds ahead of now.
func validateRandAndExpiry(rand string, exp int64, now time.Time) error {
	return validateRandAndLife(rand, exp, now, MaxLifetime)
}

// validateRandAndLife is validateRandAndExpiry for a request that lives up to maxLife seconds.
func validateRandAndLife(rand string, exp int64, now time.Time, maxLife int64) error {
	decoded, err := base64.RawURLEncoding.DecodeString(rand)
	if err != nil || len(decoded) != 16 {
		return errors.New("rand is not 16 bytes in base64url")
	}
	if exp <= now.Unix() {
		return errors.New("request is expired")
	}
	if exp > now.Unix()+maxLife {
		return fmt.Errorf("exp is more than %d seconds ahead", maxLife)
	}
	return nil
}
