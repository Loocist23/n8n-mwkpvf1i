function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Variable d'environnement manquante : ${name}`);
  }
  return value;
}

export const env = {
  port: Number(process.env.PORT ?? 3000),
  host: '0.0.0.0',
  supabaseUrl: required('SUPABASE_URL'),
  supabaseServiceRoleKey: required('SUPABASE_SERVICE_ROLE_KEY'),
  n8nWebhookUrl: required('N8N_WEBHOOK_URL'),
  n8nSharedSecret: required('N8N_SHARED_SECRET'),
  // tenants n'a pas encore de colonne `plan` : le plan appliqué est global.
  tenantPlan: (process.env.TENANT_PLAN ?? 'free').trim().toLowerCase(),
  allowedOrigins: (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
};
