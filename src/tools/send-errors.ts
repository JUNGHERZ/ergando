// A send that failed but may still have gone out. Which failure
// that is, src/tools/smtp-send.ts decides by how far the message got: only after
// it was handed over in full, without the server's answer to the final dot,
// nobody knows. Such a send is never repeated: the run escalates instead.

/** A send that may have gone out */
export class UncertainSend extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UncertainSend";
  }
}
