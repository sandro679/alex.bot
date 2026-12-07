// fetch() with readable errors ("can't reach Jupiter" instead of "fetch failed").

export async function netFetch(service, url, options = {}) {
  try {
    return await fetch(url, options);
  } catch (e) {
    const code = e.cause?.code || e.name;
    let why;
    if (e.name === 'TimeoutError' || e.name === 'AbortError') why = 'it took too long to answer';
    else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') why = 'address not found, check the internet connection';
    else if (code === 'ECONNREFUSED' || code === 'ECONNRESET') why = 'connection refused or dropped';
    else why = e.cause?.message || e.message;
    const err = new Error(`can't reach ${service} (${why})`);
    err.retryable = true;
    err.network = true;
    throw err;
  }
}
