import { createClient } from "npm:@supabase/supabase-js@2";
import { AccessToken, LiveKitAPI } from "npm:livekit-server-sdk@2.21.0";

const APP_ORIGIN = "https://nightfall-devs.github.io";
const corsHeaders = {
  "Access-Control-Allow-Origin": APP_ORIGIN,
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return reply({ error: "Method not allowed." }, 405);

  const origin = req.headers.get("origin");
  if (origin !== APP_ORIGIN) return reply({ error: "Origin not allowed." }, 403);

  const authorization = req.headers.get("authorization") || "";
  if (!authorization.startsWith("Bearer ")) {
    return reply({ error: "Sign in to start a call." }, 401);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const livekitUrl = Deno.env.get("LIVEKIT_URL");
  const livekitApiKey = Deno.env.get("LIVEKIT_API_KEY");
  const livekitApiSecret = Deno.env.get("LIVEKIT_API_SECRET");
  if (!supabaseUrl || !supabaseAnonKey || !livekitUrl || !livekitApiKey || !livekitApiSecret) {
    return reply({ error: "Video calling is not configured yet. Ask the Nightfall administrator to finish setup." }, 503);
  }

  try {
    const authClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userError } = await authClient.auth.getUser();
    if (userError || !userData.user) return reply({ error: "Your sign-in session is invalid. Please sign in again." }, 401);
    const userId = userData.user.id.toLowerCase();

    const body = await req.json();
    const roomName = typeof body?.room_name === "string" ? body.room_name : "";
    const isGeneral = roomName === "general";
    const dmMatch = /^dm:([0-9a-f-]{36}):([0-9a-f-]{36})$/i.exec(roomName);
    const isAllowedDm = !!dmMatch && [dmMatch[1].toLowerCase(), dmMatch[2].toLowerCase()].includes(userId);
    const groupMatch = /^group:([0-9a-f-]{36})$/i.exec(roomName);
    let isAllowedGroup = false;
    if (groupMatch) {
      const { data: membership, error: membershipError } = await authClient
        .from("chat_group_members")
        .select("group_id")
        .eq("group_id", groupMatch[1])
        .eq("user_id", userId)
        .maybeSingle();
      if (membershipError) {
        console.error("Group call membership check failed:", membershipError);
        return reply({ error: "Could not verify group membership." }, 500);
      }
      isAllowedGroup = !!membership;
    }
    if (!isGeneral && !isAllowedDm && !isAllowedGroup) {
      return reply({ error: "You do not have access to this conversation's call." }, 403);
    }

    const wsUrl = livekitUrl.trim();
    if (!/^wss:\/\//i.test(wsUrl)) return reply({ error: "The LiveKit project URL must start with wss://." }, 500);
    const apiHost = wsUrl.replace(/^wss:/i, "https:").replace(/\/$/, "");
    const livekit = new LiveKitAPI({ host: apiHost, apiKey: livekitApiKey, secret: livekitApiSecret });

    // Create each room with a hard server-side cap. If another request wins the
    // creation race, confirm the room exists before issuing a participant token.
    const rooms = await livekit.room.listRooms();
    if (!rooms.some((room) => room.name === roomName)) {
      try {
        await livekit.room.createRoom({
          name: roomName,
          emptyTimeout: 5 * 60,
          maxParticipants: 10,
        });
      } catch (createError) {
        const afterRace = await livekit.room.listRooms();
        if (!afterRace.some((room) => room.name === roomName)) throw createError;
      }
    }

    const token = new AccessToken(livekitApiKey, livekitApiSecret, {
      identity: userId,
      ttl: "10m",
    });
    token.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canSubscribe: true,
    });

    return reply({ server_url: wsUrl, participant_token: await token.toJwt() }, 201);
  } catch (error) {
    console.error("LiveKit token service error:", error);
    return reply({ error: "Could not prepare the video call. Please try again." }, 500);
  }
});
