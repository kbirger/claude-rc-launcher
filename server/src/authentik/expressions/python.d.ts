// The authentik expressions are Python files that Bun imports as text (`with { type: "text" }`), so they are in the binary.
declare module "*.py" {
  const content: string;
  export default content;
}
