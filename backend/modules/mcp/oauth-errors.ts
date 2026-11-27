/** RFC 6749 / RFC 7591 error, rendered as `{ error, error_description }`. */
export class McpOAuthError extends Error {
  constructor(
    public readonly error:
      | 'invalid_request'
      | 'invalid_client'
      | 'invalid_grant'
      | 'unauthorized_client'
      | 'unsupported_grant_type'
      | 'unsupported_response_type'
      | 'invalid_scope'
      | 'invalid_target'
      | 'invalid_client_metadata'
      | 'invalid_redirect_uri'
      | 'access_denied'
      | 'server_error',
    message: string,
    public readonly status = 400,
  ) {
    super(message);
  }

  toJSON() {
    return { error: this.error, error_description: this.message };
  }
}
