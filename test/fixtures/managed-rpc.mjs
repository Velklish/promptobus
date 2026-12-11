import { request } from 'node:http';

export function managedRpc(credential, connection, method, params, id, headers = {}) {
  const message = { jsonrpc: '2.0', ...(id === null ? {} : { id }), method, params };
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(message);
    const call = request(
      connection.url,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential.token}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          ...(connection.session
            ? { 'mcp-session-id': connection.session, 'mcp-protocol-version': connection.protocol }
            : {}),
          ...headers,
        },
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          text += chunk;
        });
        response.on('error', reject);
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            text,
            json: text ? JSON.parse(text) : null,
          }),
        );
      },
    );
    call.setTimeout(10000, () => call.destroy(new Error('Fixture HTTP request timed out')));
    call.on('error', reject);
    call.end(body);
  });
}
