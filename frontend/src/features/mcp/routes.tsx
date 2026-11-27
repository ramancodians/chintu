import { Route } from 'react-router-dom';
import ConnectionsPage from './ConnectionsPage';
import ConsentPage from './ConsentPage';

export { ConnectionsPage, ConsentPage };

/**
 * OAuth consent. Public-but-auth-aware (it sends signed-out users to /login and resumes afterwards).
 * Place directly inside <Routes>, outside RequireAuth/PublicOnly.
 */
export const mcpConsentRoute = <Route path="/mcp/authorize" element={<ConsentPage />} />;

/** Connections management. Place inside the protected AppLayout route group. */
export const mcpConnectionsRoute = <Route path="/connections" element={<ConnectionsPage />} />;
