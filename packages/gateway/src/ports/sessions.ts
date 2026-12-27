/**
 * Session state: the labels a caller's session has gathered. One session per token subject and
 * `Portcullis-Session` value; its labels end after it has been idle for the idle window.
 */
export interface Sessions {
  /** The session's labels for a call that is about to be decided. Marks the session in use. */
  labels(key: string, idleMs: number): Promise<readonly string[]>;
  /** Add an answer's taints to the session. Resolves only once they are stored. */
  taint(key: string, taints: readonly string[], idleMs: number): Promise<void>;
}
