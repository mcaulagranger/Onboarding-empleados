// ============================================================
// crear-empleado
//
// Crea la cuenta de un ingresante con la clave secreta, sin
// tocar la sesión del usuario de RRHH que hace la llamada.
//
// Sin wrappers: clientes explícitos y validación a mano, para
// no depender de la versión del runtime.
// ============================================================
import { createClient } from "npm:@supabase/supabase-js@2";

const URL_SB = Deno.env.get("SUPABASE_URL");

// Los proyectos nuevos usan SECRET/PUBLISHABLE; los viejos, las legacy.
const CLAVE_SECRETA = Deno.env.get("SUPABASE_SECRET_KEY") ??
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

const CLAVE_PUBLICA = Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ??
  Deno.env.get("SUPABASE_ANON_KEY");

// Diagnóstico al arrancar: aparece en la pestaña Logs
console.log("── crear-empleado arrancó ──");
console.log("SUPABASE_URL presente:", !!URL_SB);
console.log("SECRET_KEY presente:", !!Deno.env.get("SUPABASE_SECRET_KEY"));
console.log("SERVICE_ROLE_KEY presente:", !!Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"));
console.log("PUBLISHABLE_KEY presente:", !!Deno.env.get("SUPABASE_PUBLISHABLE_KEY"));
console.log("ANON_KEY presente:", !!Deno.env.get("SUPABASE_ANON_KEY"));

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
    // ── 0. ¿Están las variables de entorno? ───────────
    if (!URL_SB || !CLAVE_SECRETA || !CLAVE_PUBLICA) {
      return json({
        error: "Faltan variables de entorno en la función",
        detalle: {
          SUPABASE_URL: !!URL_SB,
          clave_secreta: !!CLAVE_SECRETA,
          clave_publica: !!CLAVE_PUBLICA,
        },
      }, 500);
    }

    // ── 1. Leer el token de la sesión ─────────────────
    const authHeader = req.headers.get("Authorization") ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();

    console.log("token recibido:", token ? `sí (${token.length} chars)` : "no");

    if (!token) {
      return json({ error: "No llegó el token de sesión" }, 401);
    }

    // ── 2. Identificar al que llama ───────────────────
    const admin = createClient(URL_SB, CLAVE_SECRETA, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const { data: userData, error: userError } = await admin.auth.getUser(token);

    if (userError || !userData?.user) {
      console.error("getUser falló:", userError?.message);
      return json({
        error: "La sesión no es válida o expiró. Cerrá sesión y volvé a entrar.",
        detalle: userError?.message ?? null,
      }, 401);
    }

    const quienLlama = userData.user.id;
    console.log("llama:", userData.user.email, quienLlama);

    // ── 3. ¿Es de RRHH? (admin o rrhh, los dos pueden dar de alta) ──
    const { data: perfil, error: perfilError } = await admin
      .from("profiles")
      .select("role")
      .eq("id", quienLlama)
      .single();

    if (perfilError) {
      console.error("perfil:", perfilError.message);
      return json({
        error: `No se pudo leer el perfil: ${perfilError.message}`,
      }, 403);
    }

    console.log("rol:", perfil?.role);

    if (perfil?.role !== "admin" && perfil?.role !== "rrhh") {
      return json({
        error: "Solo Recursos Humanos puede crear empleados",
      }, 403);
    }

    // ── 4. Validar el payload ────────────────────────
    const body = await req.json();
    const { full_name, email, password } = body;

    // Por defecto se ENVÍA INVITACIÓN por email (el flujo nuevo): el
    // empleado recibe el mail de Supabase y define su propia clave. Si
    // igual llega una contraseña y `invitar` no es true, se mantiene el
    // flujo viejo (crear con clave temporal) para no romper nada.
    const hayPassword = typeof password === "string" && password.length > 0;
    const quiereInvitar = body.invitar === true || !hayPassword;

    if (!full_name?.trim() || !email?.trim()) {
      return json({
        error: "Nombre y correo son obligatorios",
      }, 400);
    }

    if (!quiereInvitar && password.length < 6) {
      return json({
        error: "La contraseña debe tener al menos 6 caracteres",
      }, 400);
    }

    // A dónde vuelve el empleado al tocar el link del mail para definir
    // su clave. Se arma con el origin del que llama (sirve igual en
    // localhost y en producción); si no llega, se usa SITE_URL.
    const origin = req.headers.get("origin") ?? Deno.env.get("SITE_URL") ?? "";
    const redirectTo = origin ? `${origin}/establecer-clave` : undefined;

    // ── 5. Crear la cuenta ───────────────────────────
    let creado;
    let createError;

    if (quiereInvitar) {
      // Manda el mail de invitación con el template por defecto de
      // Supabase (Authentication → Email Templates → "Invite user").
      const r = await admin.auth.admin.inviteUserByEmail(
        email.trim().toLowerCase(),
        {
          data: { full_name: full_name.trim(), role: "employee" },
          redirectTo,
        },
      );
      creado = r.data;
      createError = r.error;
      console.log("invitación enviada a:", email, "redirectTo:", redirectTo);
    } else {
      const r = await admin.auth.admin.createUser({
        email: email.trim().toLowerCase(),
        password,
        email_confirm: true, // entra directo, sin verificar mail
        user_metadata: { full_name: full_name.trim(), role: "employee" },
      });
      creado = r.data;
      createError = r.error;
    }

    if (createError) {
      // deno-lint-ignore no-explicit-any
      const e = createError as any;
      const detalle = {
        name: e.name ?? null,
        status: e.status ?? null,
        code: e.code ?? null,
        message: e.message ?? null,
        completo: JSON.stringify(createError),
      };
      console.error("createUser falló:", JSON.stringify(detalle));

      const texto = String(e.message ?? "");
      const yaExiste = texto.toLowerCase().includes("already") ||
        e.code === "email_exists";

      // 500 casi siempre significa que el trigger de profiles falló
      const esErrorDeBase = e.status === 500 ||
        texto.toLowerCase().includes("database error");

      return json({
        error: yaExiste
          ? "Ya existe una cuenta con ese correo"
          : esErrorDeBase
          ? "La base rechazó la creación. Suele ser el trigger de profiles: revisá que handle_new_user() no falle."
          : `Auth rechazó la creación (status ${e.status ?? "?"}): ${texto || "sin mensaje"}`,
        detalle,
      }, 400);
    }

    // Guarda explícita: si no hubo error pero por lo que sea Supabase no
    // devolvió el usuario, cortamos acá con un mensaje claro en vez de
    // reventar más abajo con un null.
    if (!creado?.user) {
      console.error("creado.user vino vacío sin createError");
      return json({
        error: "Supabase no devolvió el usuario creado (respuesta inesperada)",
      }, 500);
    }

    const nuevoId = creado.user.id;
    console.log("creado:", nuevoId);

    // ── 6. Completar el perfil ───────────────────────
    // El trigger on_auth_user_created ya insertó la fila base.
    const { error: updateError } = await admin
      .from("profiles")
      .upsert({
        id: nuevoId,
        full_name: full_name.trim(),
        email: email.trim().toLowerCase(),
        role: "employee",
        department: body.department?.trim() || null,
        position: body.position?.trim() || null,
        start_date: body.start_date || null,
        dni: body.dni?.trim() || null,
        phone: body.phone?.trim() || null,
        // Con contraseña temporal, el admin ya la definió: no hace
        // falta forzar el paso de /establecer-clave. Con invitación,
        // arranca en false (el default de la columna) y se marca true
        // recién cuando el empleado efectivamente elige su clave ahí.
        password_set: !quiereInvitar,
      }, { onConflict: "id" });

    if (updateError) {
      console.error("update perfil:", updateError.message);
      return json({
        id: nuevoId,
        warning:
          `Cuenta creada, pero faltó guardar área y puesto: ${updateError.message}`,
      }, 200);
    }

    return json({
      id: nuevoId,
      email: creado.user.email,
      invitado: quiereInvitar,
    }, 200);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("excepción:", msg);
    return json({ error: msg }, 500);
  }
});
