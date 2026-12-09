/** One SSE message of a stream: an event name of the map and its data. */
export type StreamMessage<Events> = {
  [Name in keyof Events & string]: { event: Name; data: Events[Name] };
}[keyof Events & string];

/** One listener for each event of the map, called with the parsed data. */
export type StreamListeners<Events> = {
  [Name in keyof Events & string]: (data: Events[Name]) => void;
};

/** The event map of a hub store stream (sessions and instances): a snapshot, then one part for each host. */
export interface StoreStreamEvents<Snapshot, Part> {
  snapshot: Snapshot;
  host: Part;
}
