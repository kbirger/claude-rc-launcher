/**
 * The name of a Windows account with its administrator rights, as `instance.allowed_run_as` and the user selector have
 * it. The plain name stands for the account without these rights.
 */
export const adminEntry = (account: string): string => `${account} (admin)`;
