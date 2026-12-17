// Where Stripe returns the user: the workspace's billing page in the web app.
export function billingPageUrl(organizationId: string, query = ""): string {
  const frontend = process.env.FRONTEND_URL || "http://localhost:3000";
  return `${frontend}/organizations/${organizationId}/billing${query}`;
}
