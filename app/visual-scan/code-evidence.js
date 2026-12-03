const maxEvidenceAgeMs = 4000;

export class CodeEvidence {
  constructor(allowEmpty = false) {
    this.reset(allowEmpty);
  }

  reset(allowEmpty = this.allowEmpty) {
    this.allowEmpty = allowEmpty;
    this.last = null;
    this.confirmed = null;
    this.lastFrame = -1;
    this.emptyRun = 0;
  }

  expire(atMs) {
    if (this.last && atMs - this.last.atMs > maxEvidenceAgeMs) {
      this.last = null;
      this.confirmed = null;
    }
  }

  observe(codes, frame, atMs) {
    if (frame <= this.lastFrame) return this.confirmed;
    this.lastFrame = frame;
    this.expire(atMs);
    if (!codes.length) {
      this.emptyRun++;
      if (!this.allowEmpty || this.emptyRun > 1) {
        this.last = null;
        this.confirmed = null;
      }
      return this.confirmed;
    }
    this.emptyRun = 0;
    if (codes.length !== 1) {
      this.last = null;
      this.confirmed = null;
      return this.confirmed;
    }
    const [code] = codes;
    if (this.confirmed && code !== this.confirmed) this.confirmed = null;
    if (this.last?.code === code) {
      this.confirmed = code;
    }
    this.last = { code, atMs };
    return this.confirmed;
  }
}
