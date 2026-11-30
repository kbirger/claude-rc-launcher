export interface SystemUser {
  name: string;
  uid: number;
  gid: number;
  home: string;
}

export interface UserDirectory {
  list(): Promise<SystemUser[]>;
  get(name: string): Promise<SystemUser | undefined>;
  /** The raw passwd entry for a valid name, without the list rules (uid, shell, home). For service accounts. */
  lookup(name: string): Promise<SystemUser | undefined>;
}

export const USER_NAME_RE = /^[a-z_][a-z0-9._-]{0,31}\$?$/i;
