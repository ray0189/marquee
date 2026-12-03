/** The file itself can't be played by this engine on this device (retrying or another URL won't help). */
export class MmeUnsupported extends Error {
  readonly name = "MmeUnsupported";
}
