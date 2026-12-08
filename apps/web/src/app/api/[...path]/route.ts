import { NextRequest, NextResponse } from 'next/server';

const BACKEND_API_BASE = (
  process.env.API_INTERNAL_URL || 'http://127.0.0.1:4000/api'
).replace(/\/+$/, '');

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
  const body = hasBody ? await req.arrayBuffer() : undefined;

  try {
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers: forwardHeaders,
      body: body && body.byteLength > 0 ? body : undefined,
      cache: 'no-store',
    });

    const responseHeaders = new Headers();
    const resContentType = upstream.headers.get('content-type');
    if (resContentType) responseHeaders.set('content-type', resContentType);

    const contentDisposition = upstream.headers.get('content-disposition');
    if (contentDisposition) responseHeaders.set('content-disposition', contentDisposition);

    const resBody = await upstream.arrayBuffer();
    return new NextResponse(resBody, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch (err: any) {
    return NextResponse.json(
      {
        message: `Backend API unreachable (${BACKEND_API_BASE}): ${err?.message || 'Connection failed'}`,
      },
      { status: 502 },
    );
  }
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const PATCH = proxyRequest;
export const DELETE = proxyRequest;
