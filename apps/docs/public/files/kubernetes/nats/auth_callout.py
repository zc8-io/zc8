"""
Reference NATS auth callout for zc8 — the behaviour the production `nats-auth`
service must reproduce (RFC: zc8 auth & messaging). Tested by test_grants.py.

  client CONNECT {jwt: <sentinel>, auth_token: <token>}
  server ──▶ $SYS.REQ.USER.AUTH   (encrypted to our xkey; header Nats-Server-Xkey)
  callout ◀── authorization_response (signed: AUTH signing key; encrypted to server xkey)
                └ nats.jwt = user JWT, signed by the SCOPED key of the role, with tags.
                  Permissions come from the scoped key in the APP account, not from
                  this code: a bug here cannot widen them.

Tokens
  zd1_<deviceId>_<secret>   ESP32           -> role device   (org, device)
  zp1_<shareToken>          public visitor  -> role public   (dash)
  <Better Auth JWT>         browser user    -> role member | orgadmin (org, team...)

Identity lookups are stubs here (STUB_*); production reads Postgres (cached ~60s)
and verifies Better Auth JWTs against its JWKS.
"""
import asyncio
import base64
import hashlib
import hmac
import json
import os
import time
import uuid

import jwt as pyjwt
import nacl.public
import nats
import nkeys

# ── NATS nkey / xkey helpers ────────────────────────────────────────────────
B32 = lambda s: base64.b32decode(s + "=" * (-len(s) % 8))


def xkey_seed_raw(seed: str) -> bytes:          # "SX..." -> 32-byte curve25519 private key
    return B32(seed.strip())[2:-2]


def xkey_pub_raw(pub: str) -> bytes:            # "X..."  -> 32-byte curve25519 public key
    return B32(pub.strip())[1:-2]


def xkv1_open(priv: bytes, sender_pub: bytes, data: bytes) -> bytes:
    assert data[:4] == b"xkv1", "not an xkv1 message"
    box = nacl.public.Box(nacl.public.PrivateKey(priv), nacl.public.PublicKey(sender_pub))
    return box.decrypt(data[28:], data[4:28])


def xkv1_seal(priv: bytes, recipient_pub: bytes, data: bytes) -> bytes:
    box = nacl.public.Box(nacl.public.PrivateKey(priv), nacl.public.PublicKey(recipient_pub))
    nonce = os.urandom(24)
    return b"xkv1" + nonce + box.encrypt(data, nonce).ciphertext


def b64url(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def sign_jwt(claims: dict, kp) -> str:
    h = b64url(json.dumps({"typ": "JWT", "alg": "ed25519-nkey"}).encode())
    p = b64url(json.dumps(claims, separators=(",", ":")).encode())
    return f"{h}.{p}.{b64url(kp.sign(f'{h}.{p}'.encode()))}"


def claims_of(token: str) -> dict:
    s = token.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(s + "=" * (-len(s) % 4)))


# ── Identity stubs (production: Postgres + Better Auth JWKS) ────────────────
STUB = json.load(open(os.environ["STUB_IDENTITIES"]))   # written by test_grants.py
BA_PUBLIC_KEY = open(os.environ["BETTER_AUTH_PUBKEY"]).read()  # PEM; prod: fetch JWKS
BA_ISSUER, BA_AUDIENCE = "https://app.zc8.test", "nats"


def resolve(token: str):
    """Return (role, name, tags, ttl_seconds) or raise ValueError."""
    if token.startswith("zd1_"):                       # ESP32
        _, dev_id, secret = token.split("_", 2)
        d = STUB["devices"].get(dev_id)
        digest = hashlib.sha256(secret.encode()).hexdigest()
        if not d or not d["active"] or not hmac.compare_digest(digest, d["secret_sha256"]):
            raise ValueError("bad device credentials")
        return "device", f"dev:{dev_id}", [f"org:{d['org']}", f"device:{dev_id}"], 24 * 3600

    if token.startswith("zp1_"):                       # public dashboard share link
        dash = STUB["shares"].get(token[4:])
        if not dash:
            raise ValueError("unknown or revoked share token")
        return "public", f"public:{dash}", [f"dash:{dash}"], 3600

    # Better Auth session JWT (EdDSA, short-lived), scoped to the active org
    c = pyjwt.decode(token, BA_PUBLIC_KEY, algorithms=["EdDSA"],
                     audience=BA_AUDIENCE, issuer=BA_ISSUER)
    user, org = c["sub"], c["activeOrganizationId"]
    m = STUB["memberships"].get(user, {}).get(org)
    if m is None:
        raise ValueError("not a member of the active organization")
    ttl = max(1, min(900, int(c["exp"] - time.time())))   # never outlive the session token
    if m["role"] in ("owner", "admin"):
        return "orgadmin", f"user:{user}", [f"org:{org}"], ttl
    teams = m["teams"] or ["none"]                        # template needs >= 1 team value
    return "member", f"user:{user}", [f"org:{org}"] + [f"team:{t}" for t in teams], ttl


async def main():
    auth_kp = nkeys.from_seed(open(os.environ["AUTH_SIGNING_SEED"]).read().strip().encode())
    xkey_priv = xkey_seed_raw(open(os.environ["AUTH_XKEY_SEED"]).read())
    role_kp = {r: nkeys.from_seed(open(os.environ[f"SK_{r.upper()}"]).read().strip().encode())
               for r in ("device", "member", "orgadmin", "public")}
    app_account = open(os.environ["APP_ACCOUNT"]).read().strip()
    auth_account = open(os.environ["AUTH_ACCOUNT"]).read().strip()
    evil = os.environ.get("EVIL_OVERGRANT") == "1"        # test: try to grant pub ">"

    nc = await nats.connect(os.environ["NATS_URL"], user_credentials=os.environ["AUTH_SERVICE_CREDS"],
                            tls=_tls(), tls_handshake_first=True)

    async def handle(msg):
        server_xkey = xkey_pub_raw(msg.headers["Nats-Server-Xkey"])
        req = claims_of(xkv1_open(xkey_priv, server_xkey, msg.data).decode())["nats"]
        user_nkey, server_id = req["user_nkey"], req["server_id"]["id"]
        token = (req.get("connect_opts") or {}).get("auth_token", "")
        now = int(time.time())
        resp = {"jti": uuid.uuid4().hex, "iat": now, "iss": auth_kp.public_key.decode(),
                "aud": server_id, "sub": user_nkey,
                "nats": {"type": "authorization_response", "version": 2,
                         "issuer_account": auth_account}}
        try:
            role, name, tags, ttl = resolve(token)
            user = {"jti": uuid.uuid4().hex, "iat": now, "exp": now + ttl,
                    "iss": role_kp[role].public_key.decode(), "sub": user_nkey,
                    "aud": app_account, "name": name,
                    "nats": {"type": "user", "version": 2, "issuer_account": app_account,
                             "tags": tags}}
            if evil:
                user["nats"]["pub"] = {"allow": [">"]}
                user["nats"]["sub"] = {"allow": [">"]}
            resp["nats"]["jwt"] = sign_jwt(user, role_kp[role])
            outcome = f"grant {role:8} {name} {tags}"
        except Exception as e:                            # noqa: BLE001 — any failure = deny
            resp["nats"]["error"] = "unauthorized"
            outcome = f"deny  ({type(e).__name__}: {e})"
        await msg.respond(xkv1_seal(xkey_priv, server_xkey, sign_jwt(resp, auth_kp).encode()))
        print(f"{outcome}  via {req['server_id'].get('name')}", flush=True)

    # queue group: run 2+ replicas; each request answered once
    await nc.subscribe("$SYS.REQ.USER.AUTH", queue="auth-callout", cb=handle)
    print("auth callout ready", flush=True)
    stop = asyncio.Event()
    for s in ("SIGTERM", "SIGINT"):
        asyncio.get_running_loop().add_signal_handler(getattr(__import__("signal"), s), stop.set)
    await stop.wait()
    await nc.drain()                                     # finish in-flight logins before exit


def _tls():
    import ssl
    # The callout runs in-cluster: NATS_URL=tls://nats.nats.svc:4222, NATS_CA = nats-ca
    # (ConfigMap nats-ca in its namespace, README §5).
    return ssl.create_default_context(cafile=os.environ.get("NATS_CA") or None)


if __name__ == "__main__":
    asyncio.run(main())
