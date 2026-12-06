import { timingSafeEqual } from 'crypto';
import { APIGatewayProxyResultV2 } from 'aws-lambda';

export function json(statusCode: number, body: unknown): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  };
}

export function badRequest(message: string): APIGatewayProxyResultV2 {
  return json(400, { error: message });
}

export function unauthorized(message = 'Unauthorized'): APIGatewayProxyResultV2 {
  return json(401, { error: message });
}

export function forbidden(message = 'Forbidden'): APIGatewayProxyResultV2 {
  return json(403, { error: message });
}

export function notFound(message = 'Not found'): APIGatewayProxyResultV2 {
  return json(404, { error: message });
}

export function serverError(message = 'Internal server error'): APIGatewayProxyResultV2 {
  return json(500, { error: message });
}

export function conflict(message: string): APIGatewayProxyResultV2 {
  return json(409, { error: message });
}

export function readHeader(
  headers: Record<string, string | undefined> | undefined,
  name: string
): string | undefined {
  if (!headers) {
    return undefined;
  }

  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return value;
    }
  }

  return undefined;
}

/**
 * Constant-time string compare for API keys. Length mismatches return false
 * without throwing. Never log either argument.
 */
export function timingSafeEqualString(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length === 0 || b.length === 0) {
    return false;
  }
  if (a.length !== b.length) {
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

export function getBearerToken(authorizationHeader?: string): string | null {
  if (!authorizationHeader) {
    return null;
  }

  const match = authorizationHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1] ?? null;
}

export function parseJsonBody<T>(body?: string | null): T | null {
  if (!body) {
    return null;
  }

  try {
    return JSON.parse(body) as T;
  } catch {
    return null;
  }
}
