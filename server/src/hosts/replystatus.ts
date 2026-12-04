/** A node answer that the hub passes on as JSON: 200, or an error status from 400 to 599. */
export const isForwardableStatus = (status: number): boolean => status === 200 || (status >= 400 && status <= 599);

/** The status that the hub gives for a node answer: the status of the node when it passes, else 502. */
export const forwardableStatus = (status: number): number => (isForwardableStatus(status) ? status : 502);
