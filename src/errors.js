/** An error that is safe to show to the person who caused it. */
class AppError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
module.exports = { AppError };
