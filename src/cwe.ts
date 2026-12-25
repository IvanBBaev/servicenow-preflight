/**
 * The CWE (Common Weakness Enumeration, MITRE) entries the checks map to
 * through `meta.cwe`. Only the weaknesses some check declares are listed:
 * the SARIF reporter names each taxon from here, and the catalogue test
 * fails when a check declares an id this table does not name.
 */

/** The CWE list version the names below were taken from. */
export const CWE_VERSION = "5.1";

/** CWE names by id, as published at https://cwe.mitre.org/. */
export const CWE_NAMES: Readonly<Record<number, string>> = {
  95: "Improper Neutralization of Directives in Dynamically Evaluated Code",
  266: "Incorrect Privilege Assignment",
  306: "Missing Authentication for Critical Functionality",
  798: "Use of Hard-coded Credentials",
  862: "Missing Authorization",
  942: "Permissive Cross-domain Security Policy with Untrusted Domains",
  943: "Improper Neutralization of Special Elements in Data Query Logic",
};

/** The page of one CWE entry. */
export function cweUri(id: number): string {
  return `https://cwe.mitre.org/data/definitions/${String(id)}.html`;
}
