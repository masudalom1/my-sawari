import ApiError from "./ApiError.js";

export default class ReadTimeoutError extends ApiError {
  constructor() {
    super(504, "Read request timed out. Please try again.");
    this.name = "ReadTimeoutError";
    this.code = "READ_TIMEOUT";
  }
}
