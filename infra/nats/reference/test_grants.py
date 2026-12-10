"""
End-to-end proof of the zc8 auth & messaging design on test/local-cluster.sh.

  python3 test/test_grants.py          (from the kit root, cluster running)

Starts 2 replicas of reference/auth_callout.py (queue group, xkey-encrypted requests),
then checks every grant in the RFC matrix, request-reply commands, per-message TTL,
and that a callout trying to over-grant is capped by the scoped signing keys.
"""
import asyncio
import hashlib
import json
import os
import signal
import ssl
import subprocess
import sys
import time
import uuid

import jwt as pyjwt
import nats
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

KIT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT, W = f"{KIT}/out", f"{KIT}/test/.cluster"
CA = f"{W}/tls/pubca.crt"          # devices/browsers verify the public *.example.com cert
CA_INTERNAL = f"{W}/tls/ca.crt"    # in-cluster services verify the internal cert (nats-ca)
URLS = ["tls://zc8.example.com:4222", "tls://zc8.example.com:4232", "tls://zc8.example.com:4242"]
SVC_URLS = ["tls://nats.nats.svc:4222", "tls://nats.nats.svc:4232", "tls://nats.nats.svc:4242"]

h = lambda: uuid.uuid4().hex                      # stands in for UUIDv7 hex (32 chars)
ORG_A, ORG_B = h(), h()
TEAM_A1, TEAM_A2, TEAM_B1 = h(), h(), h()
DEV_A, DEV_B = h(), h()
DASH_1, DASH_2 = h(), h()
SECRET_A = "s3cr3t-" + h()
SHARE_1 = h() + h()

results = []


def check(name, ok, detail=""):
    results.append(ok)
    print(("PASS  " if ok else "FAIL  ") + name + (f"   [{detail}]" if detail and not ok else ""), flush=True)


def tls():
    return ssl.create_default_context(cafile=CA)


# ── Fake Better Auth (EdDSA JWT) + identity stubs ───────────────────────────
ba_key = Ed25519PrivateKey.generate()
os.makedirs(f"{W}/stub", exist_ok=True)
open(f"{W}/stub/ba.pub.pem", "wb").write(ba_key.public_key().public_bytes(
    serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))


def ba_token(user, org, exp_in=900, aud="nats"):
    now = int(time.time())
    return pyjwt.encode({"sub": user, "activeOrganizationId": org, "iss": "https://app.zc8.test",
                         "aud": aud, "iat": now, "exp": now + exp_in}, ba_key, algorithm="EdDSA")


stub = {
    "devices": {DEV_A: {"org": ORG_A, "active": True, "secret_sha256": hashlib.sha256(SECRET_A.encode()).hexdigest()},
                DEV_B: {"org": ORG_B, "active": False, "secret_sha256": hashlib.sha256(b"x").hexdigest()}},
    "shares": {SHARE_1: DASH_1},
    "memberships": {
        "alice": {ORG_A: {"role": "member", "teams": [TEAM_A1]}},
        "carol": {ORG_A: {"role": "member", "teams": [TEAM_A1, TEAM_A2]}},
        "dave":  {ORG_A: {"role": "member", "teams": []}},
        "bob":   {ORG_A: {"role": "admin", "teams": []}},
    },
}
json.dump(stub, open(f"{W}/stub/identities.json", "w"))


PIDFILE = f"{W}/callout.pids"


def kill_leftovers():
    """Stop callout replicas left by an earlier, interrupted run (they would answer
    logins with stale stub identities)."""
    if os.path.exists(PIDFILE):
        for pid in open(PIDFILE).read().split():
            try:
                os.kill(int(pid), signal.SIGKILL)
            except (ProcessLookupError, ValueError):
                pass
        os.remove(PIDFILE)


def start_callouts(n=2, evil=False):
    kill_leftovers()
    env = dict(os.environ, STUB_IDENTITIES=f"{W}/stub/identities.json", BETTER_AUTH_PUBKEY=f"{W}/stub/ba.pub.pem",
               AUTH_SIGNING_SEED=f"{OUT}/auth-signing.nk", AUTH_XKEY_SEED=f"{OUT}/auth-xkey.nk",
               SK_DEVICE=f"{OUT}/sk-device.nk", SK_MEMBER=f"{OUT}/sk-member.nk",
               SK_ORGADMIN=f"{OUT}/sk-orgadmin.nk", SK_PUBLIC=f"{OUT}/sk-public.nk",
               APP_ACCOUNT=f"{OUT}/app-account.pub", AUTH_ACCOUNT=f"{OUT}/auth-account.pub",
               AUTH_SERVICE_CREDS=f"{OUT}/auth-service.creds", NATS_CA=CA_INTERNAL,
               EVIL_OVERGRANT="1" if evil else "0")
    procs = []
    for i in range(n):
        env["NATS_URL"] = SVC_URLS[i * 2 % 3]
        procs.append(subprocess.Popen([sys.executable, f"{KIT}/reference/auth_callout.py"], env=env,
                                      stdout=open(f"{W}/callout{i}.log", "w"), stderr=subprocess.STDOUT))
    open(PIDFILE, "w").write(" ".join(str(p.pid) for p in procs))
    time.sleep(2)
    return procs


def stop(procs):
    for p in procs:
        p.send_signal(signal.SIGTERM)
    for p in procs:
        try:
            p.wait(timeout=10)
        except subprocess.TimeoutExpired:
            p.kill()
    if os.path.exists(PIDFILE):
        os.remove(PIDFILE)


# ── Client helpers ──────────────────────────────────────────────────────────
class Client:
    def __init__(self, nc, errs):
        self.nc, self.errs = nc, errs

    async def can_sub(self, subj):
        n = len(self.errs)
        await self.nc.subscribe(subj)
        await self.nc.flush(); await asyncio.sleep(0.3)
        return len(self.errs) == n

    async def can_pub(self, subj):
        n = len(self.errs)
        await self.nc.publish(subj, b"x")
        await self.nc.flush(); await asyncio.sleep(0.3)
        return len(self.errs) == n


async def login(token, url=URLS[0]):
    errs = []

    async def ecb(e):
        errs.append(str(e))
    nc = await nats.connect(url, user_credentials=f"{OUT}/sentinel.creds", token=token, tls=tls(),
                            tls_handshake_first=True, error_cb=ecb, allow_reconnect=False,
                            max_reconnect_attempts=0, connect_timeout=4)
    return Client(nc, errs)


async def service(name, url=SVC_URLS[1]):
    ctx = ssl.create_default_context(cafile=CA_INTERNAL)
    return await nats.connect(url, user_credentials=f"{OUT}/{name}.creds", tls=ctx, tls_handshake_first=True)


async def rejected(token):
    try:
        c = await login(token)
        await c.nc.close()
        return False
    except Exception:
        return True


async def receives(client_nc, subj, publisher, pub_subj):
    got = asyncio.get_running_loop().create_future()

    async def cb(m):
        if not got.done():
            got.set_result(m.data)
    await client_nc.subscribe(subj, cb=cb)
    await client_nc.flush(); await asyncio.sleep(0.2)
    await publisher.publish(pub_subj, b"hello"); await publisher.flush()
    try:
        await asyncio.wait_for(got, 2)
        return True
    except asyncio.TimeoutError:
        return False


async def main():
    procs = start_callouts()
    parser = await service("parser")

    # 1. Rejections
    check("bad device secret rejected", await rejected(f"zd1_{DEV_A}_wrong"))
    check("inactive device rejected", await rejected(f"zd1_{DEV_B}_x"))
    check("revoked/unknown share token rejected", await rejected("zp1_" + h()))
    check("expired Better Auth JWT rejected", await rejected(ba_token("alice", ORG_A, exp_in=-60)))
    check("Better Auth JWT for another audience rejected", await rejected(ba_token("alice", ORG_A, aud="web")))
    check("user not member of active org rejected", await rejected(ba_token("alice", ORG_B)))
    try:
        anon = await nats.connect(URLS[0], tls=tls(), tls_handshake_first=True, allow_reconnect=False,
                                  max_reconnect_attempts=0, connect_timeout=4)
        await anon.close(); check("anonymous (no sentinel) rejected", False)
    except Exception:
        check("anonymous (no sentinel) rejected", True)

    # 2. Device
    dev = await login(f"zd1_{DEV_A}_{SECRET_A}", URLS[2])
    check("device: publish own ingest subject", await dev.can_pub(f"ingest.{ORG_A}.{DEV_A}"))
    check("device: publish other device's subject denied", not await dev.can_pub(f"ingest.{ORG_A}.{DEV_B}"))
    check("device: publish other org denied", not await dev.can_pub(f"ingest.{ORG_B}.{DEV_A}"))
    check("device: publish rt.> denied", not await dev.can_pub(f"rt.{ORG_A}.{TEAM_A1}.p.{DEV_A}"))
    check("device: arbitrary _INBOX publish denied", not await dev.can_pub("_INBOX.abc"))
    check("device: subscribe other device's commands denied", not await dev.can_sub(f"cmd.{ORG_A}.{DEV_B}"))
    dev2 = await login(f"zd1_{DEV_A}_{SECRET_A}", URLS[2])

    # 2b. INGEST: device publishes plainly, the stream stores it; adapters publish with ack;
    #     the parser reads it through a durable consumer and acks.
    pjs = parser.jetstream()
    mark = h()
    await dev.nc.publish(f"ingest.{ORG_A}.{DEV_A}", mark.encode(), headers={"Nats-Msg-Id": f"{DEV_A}-{mark}"})
    await dev.nc.flush(); await asyncio.sleep(0.5)
    try:
        m = await pjs.get_last_msg("INGEST", f"ingest.{ORG_A}.{DEV_A}")
        check("INGEST stores a device's plain publish", m.data.decode() == mark)
    except Exception as e:
        check("INGEST stores a device's plain publish", False, repr(e))
    adapters = await service("adapters", SVC_URLS[0])
    ajs = adapters.jetstream()
    try:
        a1 = await ajs.publish(f"ingest.{ORG_A}.{DEV_B}", b"http-post", headers={"Nats-Msg-Id": "u-" + mark})
        a2 = await ajs.publish(f"ingest.{ORG_A}.{DEV_B}", b"http-post", headers={"Nats-Msg-Id": "u-" + mark})
        check("adapters: publish to INGEST with ack", a1.stream == "INGEST" and a1.seq > 0)
        check("adapters: retry with same Msg-Id is a duplicate", a2.duplicate and a2.seq == a1.seq)
    except Exception as e:
        check("adapters: publish to INGEST with ack", False, repr(e))
        check("adapters: retry with same Msg-Id is a duplicate", False, repr(e))
    adapters_errs = []
    async def aerr(e):
        adapters_errs.append(str(e))
    actx = ssl.create_default_context(cafile=CA_INTERNAL)
    ad2 = await nats.connect(SVC_URLS[0], user_credentials=f"{OUT}/adapters.creds", tls=actx,
                             tls_handshake_first=True, error_cb=aerr)
    ad = Client(ad2, adapters_errs)
    check("adapters: publish rt.> denied", not await ad.can_pub(f"rt.{ORG_A}.{TEAM_A1}.t.{DEV_A}"))
    check("adapters: JetStream API denied", not await ad.can_pub("$JS.API.STREAM.LIST"))
    await ad2.close()
    try:
        sub = await pjs.pull_subscribe(f"ingest.>", durable="parser-test", stream="INGEST")
        msgs = await sub.fetch(2, timeout=3)
        for mm in msgs:
            await mm.ack_sync()
        check("parser: durable consumer on INGEST fetches and acks", len(msgs) >= 1)
        await pjs.delete_consumer("INGEST", "parser-test")
    except Exception as e:
        check("parser: durable consumer on INGEST fetches and acks", False, repr(e))

    # 3. Commands: dispatcher → device request-reply (device may answer once)
    async def on_cmd(m):
        await m.respond(json.dumps({"id": json.loads(m.data)["id"], "status": "ok"}).encode())
    await dev2.nc.subscribe(f"cmd.{ORG_A}.{DEV_A}", cb=on_cmd)
    await dev2.nc.flush()
    disp = await service("dispatcher", SVC_URLS[0])
    try:
        r = await disp.request(f"cmd.{ORG_A}.{DEV_A}", json.dumps({"id": "c1", "op": "reboot"}).encode(), timeout=3)
        check("command request-reply: device acks", json.loads(r.data)["status"] == "ok")
    except Exception as e:
        check("command request-reply: device acks", False, repr(e))
    try:
        await disp.request(f"cmd.{ORG_A}.{h()}", b"{}", timeout=2)
        check("command to offline device: instant no-responders", False)
    except nats.errors.NoRespondersError:
        check("command to offline device: instant no-responders", True)
    except Exception as e:
        check("command to offline device: instant no-responders", False, repr(e))

    # 4. COMMANDS stream: per-message TTL + dedup by command id
    api = await service("api", SVC_URLS[2])
    js = api.jetstream()
    cid = h()
    subj = f"commands.{ORG_A}.{DEV_A}"
    a1 = await js.publish(subj, b"open-valve", headers={"Nats-Msg-Id": cid, "Nats-TTL": "2s"})
    a2 = await js.publish(subj, b"open-valve", headers={"Nats-Msg-Id": cid, "Nats-TTL": "2s"})
    check("command dedup by id (second publish is duplicate)", a2.duplicate and a1.seq == a2.seq)
    await asyncio.sleep(3.5)
    try:
        await js.get_msg("COMMANDS", seq=a1.seq)
        check("expired command removed by per-message TTL", False)
    except Exception:
        check("expired command removed by per-message TTL", True)

    # 5. Browser member (one team)
    alice = await login(ba_token("alice", ORG_A), URLS[1])
    check("member: receives own team (team-visible)",
          await receives(alice.nc, f"rt.{ORG_A}.{TEAM_A1}.>", parser, f"rt.{ORG_A}.{TEAM_A1}.t.{DEV_A}"))
    check("member: other team's team-visible denied", not await alice.can_sub(f"rt.{ORG_A}.{TEAM_A2}.t.>"))
    check("member: other team's org-visible allowed", await alice.can_sub(f"rt.{ORG_A}.{TEAM_A2}.o.>"))
    check("member: other org's org-visible denied", not await alice.can_sub(f"rt.{ORG_B}.{TEAM_B1}.o.>"))
    check("member: any org's public allowed", await alice.can_sub(f"rt.{ORG_B}.{TEAM_B1}.p.>"))
    check("member: cannot publish", not await alice.can_pub(f"rt.{ORG_A}.{TEAM_A1}.t.x"))
    check("member: cannot read ingest", not await alice.can_sub(f"ingest.{ORG_A}.>"))
    check("member: cannot touch JetStream API", not await alice.can_pub("$JS.API.STREAM.LIST"))

    # 6. Member of two teams (multi-value tag expansion), member of no team
    carol = await login(ba_token("carol", ORG_A), URLS[0])
    check("member of 2 teams: team 1 allowed", await carol.can_sub(f"rt.{ORG_A}.{TEAM_A1}.t.>"))
    check("member of 2 teams: team 2 allowed", await carol.can_sub(f"rt.{ORG_A}.{TEAM_A2}.t.>"))
    dave = await login(ba_token("dave", ORG_A), URLS[0])
    check("member with no team: org-visible allowed", await dave.can_sub(f"rt.{ORG_A}.*.o.>"))
    check("member with no team: team-visible denied", not await dave.can_sub(f"rt.{ORG_A}.{TEAM_A1}.t.>"))

    # 7. Org admin
    bob = await login(ba_token("bob", ORG_A), URLS[2])
    check("orgadmin: everything live in own org", await bob.can_sub(f"rt.{ORG_A}.>"))
    check("orgadmin: other org denied", not await bob.can_sub(f"rt.{ORG_B}.>"))
    check("orgadmin: other org's public allowed", await bob.can_sub(f"rt.{ORG_B}.*.p.>"))

    # 8. Public dashboard visitor
    vis = await login("zp1_" + SHARE_1, URLS[1])
    check("public: receives its dashboard feed",
          await receives(vis.nc, f"pub.{DASH_1}.>", parser, f"pub.{DASH_1}.w1"))
    check("public: other dashboard denied", not await vis.can_sub(f"pub.{DASH_2}.>"))
    check("public: rt.> denied", not await vis.can_sub(f"rt.*.*.p.>"))
    check("public: cannot publish", not await vis.can_pub(f"pub.{DASH_1}.w1"))

    for c in (dev, dev2, alice, carol, dave, bob, vis):
        await c.nc.close()
    for c in (parser, disp, api, adapters):
        await c.close()

    # 9. Callouts shared the load and survived graceful stop
    stop(procs)
    counts = [open(f"{W}/callout{i}.log").read().count("grant") for i in range(2)]
    check("2 callout replicas shared logins (queue group)", all(c > 0 for c in counts), str(counts))

    # 10. A callout that tries to grant everything: the server refuses any user JWT
    #     signed by a scoped key that carries its own permissions (fails closed).
    procs = start_callouts(n=1, evil=True)
    check("over-granting callout: device login refused", await rejected(f"zd1_{DEV_A}_{SECRET_A}"))
    check("over-granting callout: member login refused", await rejected(ba_token("alice", ORG_A)))
    stop(procs)

    print(f"\n{sum(results)}/{len(results)} passed")
    sys.exit(0 if all(results) else 1)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    finally:
        kill_leftovers()
