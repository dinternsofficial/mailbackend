export function notFoundHandler(req, res) {
  res.status(404).json({
    success: false,
    error: `Route not found: ${req.method} ${req.originalUrl}`,
  });
}

export function errorHandler(err, req, res, _next) {
  const status = err.statusCode || err.status || 500;
  if (status >= 500 && process.env.NODE_ENV !== 'test') {
    console.error('[Server Error]', err);
  }
  res.status(status).json({
    success: false,
    error: err.expose || status < 500 ? err.message : 'Internal server error',
    ...(err.details ? { details: err.details } : {}),
  });
}
