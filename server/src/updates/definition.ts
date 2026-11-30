/** The version of the Windows service definition that is installed, and the version that this release expects. */
export interface DefinitionStatus {
  installed: number;
  required: number;
}
