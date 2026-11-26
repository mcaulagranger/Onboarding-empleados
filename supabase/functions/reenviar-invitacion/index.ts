// ============================================================
// reenviar-invitacion
//
// Vuelve a mandarle a un empleado el mail para definir su
// contraseña, cuando el link anterior venció o se perdió.
//
// - Si todavía no confirmó la cuenta: reenvía la invitación
//   (template "Invite user").
// - Si ya la confirmó pero nunca definió clave: manda el mail de
//   recuperación (template "Reset password").
// En los dos casos el link vuelve a /establecer-clave.
//
// Solo admin y rrhh pueden llamarla, y solo para empleados que
// todavía no definieron su clave (profiles.password_set = false).
// No crea ni modifica cuentas: únicamente envía el mail.
// ============================================================
import { createClient } from "npm:@supabase/supabase-js@2";

const URL_SB = Deno.env.get("SUPABASE_URL");
const CLAVE_SECRETA = Deno.env.get("SUPABASE_SECRET_KEY") ??
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: cors });
  }

  try {
    if (!URL_SB || !CLAVE_SECRETA) {
      return json({ error: "Faltan variables de entorno en la función" }, 500);
    }

    // ── 1. ¿Quién llama? ─────────────────────────────
    const token = (req.headers.get("Authorization") ?? "")
      .replace(/^Bearer\s+/i, "").trim();
    if (!token) return json({ error: "No llegó el token de sesión" }, 401);

    const admin = createClient(URL_SB, CLAVE_SECRETA, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const { data: userData, error: userError } = await admin.auth.getUser(token);
    if (userError || !userData?.user) {
      return json({
        error: "La sesión no es válida o expiró. Cerrá sesión y volvé a entrar.",
      }, 401);
    }

    const { data: perfil } = await admin
      .from("profiles")
      .select("role")
      .eq("id", userData.user.id)
      .single();

    if (perfil?.role !== "admin" && perfil?.role !== "rrhh") {
      return json({ error: "Solo Recursos Humanos puede reenviar invitaciones" }, 403);
    }

    // ── 2. ¿A quién? ─────────────────────────────────
    const body = await req.json().catch(() => ({}));
    const employeeId = body?.employee_id;
    if (!employeeId) return json({ error: "Falta employee_id" }, 400);

    const { data: emp, error: empError } = await admin
      .from("profiles")
      .select("id, full_name, role, password_set, is_active")
      .eq("id", employeeId)
      .single();

    if (empError || !emp) return json({ error: "Empleado no encontrado" }, 404);
    if (emp.role !== "employee") {
      return json({ error: "Solo se puede reenviar a empleados" }, 400);
    }
    if (emp.is_active === false) {
      return json({ error: "La cuenta está desactivada" }, 400);
    }
    if (emp.password_set === true) {
      return json({
        error: "Este empleado ya definió su contraseña; no hace falta reenviar.",
      }, 400);
    }

    const { data: authData, error: authError } = await admin.auth.admin
      .getUserById(employeeId);
    if (authError || !authData?.user?.email) {
      return json({ error: "No se encontró la cuenta de acceso del empleado" }, 404);
    }
    const authUser = authData.user;
    const email = authUser.email!;

    // Mismo criterio que crear-empleado para armar el link de vuelta.
    const origin = req.headers.get("origin") ?? Deno.env.get("SITE_URL") ?? "";
    const redirectTo = origin ? `${origin}/establecer-clave` : undefined;

    // ── 3. Enviar el mail ────────────────────────────
    let sendError;
    let modo: "invitacion" | "recuperacion";

    if (!authUser.email_confirmed_at) {
      modo = "invitacion";
      const r = await admin.auth.admin.inviteUserByEmail(email, {
        data: { full_name: emp.full_name, role: "employee" },
        redirectTo,
      });
      sendError = r.error;
    } else {
      modo = "recuperacion";
      const r = await admin.auth.resetPasswordForEmail(email, { redirectTo });
      sendError = r.error;
    }

    if (sendError) {
      // deno-lint-ignore no-explicit-any
      const e = sendError as any;
      console.error(`reenvío (${modo}) falló:`, JSON.stringify({
        status: e.status ?? null, code: e.code ?? null, message: e.message ?? null,
      }));
      const limite = e.status === 429 || e.code === "over_email_send_rate_limit";
      return json({
        error: limite
          ? "Se alcanzó el límite de mails de Supabase. Probá de nuevo en un rato."
          : `No se pudo enviar el mail: ${e.message ?? "error desconocido"}`,
      }, limite ? 429 : 400);
    }

    console.log(`reenvío (${modo}) a:`, email, "redirectTo:", redirectTo);
    return json({ ok: true, email, modo }, 200);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("excepción:", msg);
    return json({ error: msg }, 500);
  }
});
