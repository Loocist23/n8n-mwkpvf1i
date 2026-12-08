import { createClient } from '@supabase/supabase-js';
import { env } from './env.js';

// service_role : contourne la RLS. Uniquement côté serveur, jamais dans le front ni dans n8n.
export const supabase = createClient(env.supabaseUrl, env.supabaseServiceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});
