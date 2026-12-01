import { redirect } from "next/navigation";

// Redirect `/download` (and any in-app links pointing to `/download`) to the
// deployment's self-hosted BayClaw desktop shell download page served by Caddy.
export default function DownloadPage() {
  redirect("/downloads/shell/");
}
