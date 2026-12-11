import { readNaxmlJournal, type ReadResult } from "./naxml-pjr.js";
import { readStrictNaxmlJournal } from "./naxml-pjr-strict.js";

export * from "./naxml-pjr.js";
export { readStrictNaxmlJournal } from "./naxml-pjr-strict.js";
export { parseXml, XmlError, type XmlElement } from "./xml.js";

/**
 * File formats the app can read. A register system in the catalog names its format; adding a register that writes a
 * new format means adding its reader here (the store computer does not change: it only collects files).
 */
export const REGISTER_FORMATS = ["naxml_pjr"] as const;
export type RegisterFormat = (typeof REGISTER_FORMATS)[number];

export function readRegisterDocument(format: RegisterFormat, content: string, docKey: string, options?: { readonly strict?: boolean }): ReadResult {
  switch (format) {
    case "naxml_pjr": return options?.strict === true ? readStrictNaxmlJournal(content, docKey) : readNaxmlJournal(content, docKey);
  }
}
