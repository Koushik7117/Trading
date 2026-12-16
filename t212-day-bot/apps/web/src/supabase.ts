import { createBrowserRpcApi, type BrowserRpcApi } from "@t212/core/browser";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL ?? "";
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY ?? "";

export const browserApi: BrowserRpcApi | null =
  supabaseUrl && supabaseAnonKey
    ? createBrowserRpcApi(supabaseUrl, supabaseAnonKey)
    : null;
