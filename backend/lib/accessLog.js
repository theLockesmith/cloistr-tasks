// Request logging that never records the address itself. Some addresses carry a
// secret (the private calendar feed's token is in its path), and query strings
// can hold whatever a client puts there. The route pattern says which endpoint
// was called, which is what the log is for.
import morgan from 'morgan';

/** The matched route as written in the code, e.g. "/api/ical/:token.ics". */
export const routePattern = (req) => req.route?.path ?? '(no route)';

morgan.token('route', routePattern);

// Apache "combined" with the route in place of the address, and "-" for the
// referrer, which is an address too.
export const accessLog = morgan(
  ':remote-addr - :remote-user [:date[clf]] ":method :route HTTP/:http-version" ' +
  ':status :res[content-length] "-" ":user-agent"'
);
