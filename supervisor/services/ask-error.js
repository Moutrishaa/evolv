// Errors for "Ask about a project". The message is written for the user, so it is safe to show.
import { ApiError } from '../middleware/http.js';
import { ASK_ERROR_STATUS } from '../constants/ask.js';

/** @param {keyof typeof ASK_ERROR_STATUS} code @param {string} message */
export const askError = (code, message) => new ApiError(ASK_ERROR_STATUS[code] ?? 500, code, message);
