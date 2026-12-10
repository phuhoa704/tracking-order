import { NextRequest, NextResponse } from 'next/server';

const BACKEND_API_BASE = (
  process.env.API_INTERNAL_URL || 'http://127.0.0.1:4000/api'
).replace(/\/+$/, '');

const COPIED_RESPONSE_HEADERS = ['content-type', 'content-disposition', 'cache-control', 'retry-after'];

async function proxyRequest(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  const { path } = await context.params;
  const targetPath = path.join('/');
  const query = req.nextUrl.search;
  const targetUrl = `${BACKEND_API_BASE}/${targetPath}${query}`;

  const forwardHeaders = new Headers();
  const authHeader = req.headers.get('authorization');
  if (authHeader) forwardHeaders.set('authorization', authHeader);

  const contentType = req.headers.get('content-type');
  if (contentType) forwardHeaders.set('content-type', contentType);

  const accept = req.headers.get('accept');
  if (accept) forwardHeaders.set('accept', accept);

  const clientIp = req.headers.get('x-forwarded-for')?.split(',').pop()?.trim();
  if (clientIp) forwardHeaders.set('x-forwarded-for', clientIp);

  const hasBody = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());

  try {
    const body = hasBody ? await req.arrayBuffer() : undefined;
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers: forwardHeaders,
      body: body && body.byteLength > 0 ? body : undefined,
      cache: 'no-store',
    });

    const responseHeaders = new Headers();
    for (const name of COPIED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }

    const resBody = await upstream.arrayBuffer();
    return new NextResponse(resBody, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch (err: unknown) {
    // The URL, path, query (a carrier webhook token) and error message stay out of the log and the answer.
    const errorName = err instanceof Error ? err.name : 'UnknownError';
    console.error(`API proxy: backend unreachable (${errorName})`);
    return NextResponse.json({ message: 'Backend API unreachable' }, { status: 502 });
  }
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const PATCH = proxyRequest;
export const DELETE = proxyRequest;
