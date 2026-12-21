const JSON_RPC_CONTENT_TYPE =
  /^application\/(?:json|json-rpc)(?:\s*;\s*charset\s*=\s*(?:"[a-z0-9._-]+"|[a-z0-9._-]+))?$/i;

export class UnexpectedJsonRpcContentTypeError extends Error {
  readonly code = "UNEXPECTED_JSON_RPC_CONTENT_TYPE";

  constructor() {
    super("Unexpected JSON-RPC response content type");
    this.name = "UnexpectedJsonRpcContentTypeError";
  }
}

export function assertJsonRpcResponseContentType(value: string | null): void {
  if (!value || !JSON_RPC_CONTENT_TYPE.test(value.trim())) {
    throw new UnexpectedJsonRpcContentTypeError();
  }
}
