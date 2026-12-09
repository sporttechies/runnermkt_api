class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    if (code) this.errorCode = code;
  }
}
module.exports = { HttpError };
