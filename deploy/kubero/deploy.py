#!/usr/bin/env python3
"""Deploys TaleStudio on Kubero: storage (SeaweedFS), Temporal, then the web app with its PostgreSQL.

  KUBERO_PASSWORD=… python3 deploy/kubero/deploy.py [storage|temporal|studio …]

Secrets live in deploy/kubero/secrets.env (gitignored, generated on first run); RODIUM_API_KEY is read from the
root .env. Re-running updates the existing apps. Every pod start clones and builds BRANCH.
"""
import json, os, pathlib, secrets, sys, urllib.error, urllib.request

HERE = pathlib.Path(__file__).resolve().parent
KUBERO = os.environ.get("KUBERO_URL", "https://kubero.169.58.195.18.sslip.io")
HOST = os.environ.get("STUDIO_HOST", "studio.pokou.app")
S3_HOST = os.environ.get("S3_HOST", "s3-studio.169.58.195.18.sslip.io")
BRANCH = os.environ.get("BRANCH", "deploy/studio")
PIPELINE, PHASE = "talestudio", "production"


def read_env(path):
    lines = path.read_text().splitlines() if path.exists() else []
    return {k: v for k, v in (l.split("=", 1) for l in lines if "=" in l and not l.startswith("#"))}


def load_secrets():
    path = HERE / "secrets.env"
    env = read_env(path)
    for k in ("BETTER_AUTH_SECRET", "POSTGRES_PASSWORD", "POSTGRES_ADMIN_PASSWORD", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"):
        env.setdefault(k, secrets.token_hex(10 if k == "S3_ACCESS_KEY_ID" else 24))
    path.touch(mode=0o600)
    path.write_text("".join(f"{k}={v}\n" for k, v in env.items()))
    return env


def call(method, path, body=None, token=None):
    headers = {"Content-Type": "application/json", "User-Agent": "talestudio-deploy"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(KUBERO + path, json.dumps(body).encode() if body is not None else None, headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=90) as res:
            status, text = res.status, res.read().decode()
    except urllib.error.HTTPError as err:
        status, text = err.code, err.read().decode()
    try:
        return status, json.loads(text)
    except ValueError:
        return status, None


ROOT_CTX = {"allowPrivilegeEscalation": False, "readOnlyRootFilesystem": False, "runAsNonRoot": False, "runAsUser": 0, "runAsGroup": 0, "capabilities": {"add": [], "drop": []}}


def app(name, image, port, run, *, build="echo 'no build step'", env=None, cpu="100m", mem="256Mi", limit="768Mi", host=None, health=None, volumes=(), addons=(), git=False, ctx=ROOT_CTX):
    repo, tag = image.rsplit(":", 1)
    resources = {"requests": {"cpu": cpu, "memory": mem}, "limits": {"memory": limit}}
    scaling = {"minReplicas": 1, "maxReplicas": 1, "targetCPUUtilizationPercentage": 80, "targetMemoryUtilizationPercentage": 80}
    url = "https://github.com/ptchabao/talestudio.git" if git else ""
    return {
        "name": name, "pipeline": PIPELINE, "phase": PHASE, "sleep": "disabled",
        "deploymentstrategy": "git" if git else "docker", "buildstrategy": "plain",
        "gitrepo": {"admin": False, "clone_url": url, "ssh_url": "git@github.com:ptchabao/talestudio.git" if git else ""},
        "branch": BRANCH if git else "", "autodeploy": False,
        "podsize": {"name": name, "description": name, "resources": resources}, "resources": resources,
        "autoscale": False, "autoscaling": {"enabled": False},
        "basicAuth": {"enabled": False, "realm": "Authenticate", "accounts": []},
        "envVars": [{"name": k, "value": v} for k, v in (env or {}).items()],
        "extraVolumes": list(volumes), "cronjobs": [], "addons": list(addons), "imagePullSecrets": [],
        "web": {"replicaCount": 1, "autoscaling": scaling}, "worker": {"replicaCount": 0, "autoscaling": scaling},
        "image": {
            "containerPort": port, "pullPolicy": "IfNotPresent", "repository": repo, "tag": tag,
            "fetch": {"repository": "ghcr.io/kubero-dev/buildpacks/fetch", "tag": "v1.2", "securityContext": ROOT_CTX},
            "build": {"repository": repo, "tag": tag, "command": build, "securityContext": ROOT_CTX},
            "run": {"repository": repo, "tag": tag, "command": run, "readOnlyAppStorage": False, "securityContext": ctx},
        },
        "service": {"port": 80, "type": "ClusterIP"},
        "serviceAccount": {"annotations": {}, "create": True, "name": ""},
        "healthcheck": {"enabled": bool(health), "path": health or "/", "startupSeconds": 180, "timeoutSeconds": 5, "periodSeconds": 15},
        "vulnerabilityscan": {"enabled": False, "schedule": "0 0 * * *", "image": {"repository": "aquasec/trivy", "tag": "latest"}},
        "ingress": {
            "enabled": bool(host), "className": "traefik",
            "annotations": {"cert-manager.io/cluster-issuer": "letsencrypt-prod", "kubernetes.io/tls-acme": "true"} if host else {},
            "hosts": [{"host": host, "paths": [{"path": "/", "pathType": "Prefix"}]}] if host else [],
            "tls": [{"hosts": [host], "secretName": f"{name}-tls"}] if host else [],
        },
    }


def volume(name, size, mount):
    return {"name": name, "emptyDir": False, "storageClass": "local-path", "size": size, "accessModes": ["ReadWriteOnce"], "mountPath": mount}


def apps(s):
    identities = json.dumps({"identities": [{"name": "studio", "credentials": [{"accessKey": s["S3_ACCESS_KEY_ID"], "secretKey": s["S3_SECRET_ACCESS_KEY"]}], "actions": ["Admin", "Read", "Write", "List", "Tagging"]}]})
    storage = app(
        "studio-s3", "chrislusf/seaweedfs:4.50", 8333,
        "printf '%s' \"$STUDIO_IDENTITIES\" > /tmp/s3.json && exec weed server -dir=/data -ip.bind=0.0.0.0 -master.volumeSizeLimitMB=1024 -volume.max=0 -s3 -s3.port=8333 -s3.config=/tmp/s3.json",
        env={"STUDIO_IDENTITIES": identities}, host=S3_HOST, health="/healthz", volumes=[volume("studio-s3-data", "20Gi", "/data")],
    )
    temporal = app(
        "studio-temporal", "temporalio/auto-setup:1.29.1", 7233, "exec /etc/temporal/entrypoint.sh autosetup",
        env={"DB": "postgres12", "DB_PORT": "5432", "POSTGRES_USER": "postgres", "POSTGRES_PWD": s["POSTGRES_ADMIN_PASSWORD"], "POSTGRES_SEEDS": "studio-postgres"},
    )
    rodium = read_env(HERE.parent.parent / ".env").get("RODIUM_API_KEY") or sys.exit("RODIUM_API_KEY missing from .env")
    env = {
        "NEXT_PUBLIC_APP_URL": f"https://{HOST}", "BETTER_AUTH_URL": f"https://{HOST}", "BETTER_AUTH_SECRET": s["BETTER_AUTH_SECRET"],
        "DATABASE_URL": f"postgres://talestudio:{s['POSTGRES_PASSWORD']}@studio-postgres:5432/talestudio",
        "S3_BUCKET": "talestudio", "S3_REGION": "us-east-1", "S3_ENDPOINT": f"https://{S3_HOST}",
        "S3_ACCESS_KEY_ID": s["S3_ACCESS_KEY_ID"], "S3_SECRET_ACCESS_KEY": s["S3_SECRET_ACCESS_KEY"],
        "TEMPORAL_ADDRESS": "studio-temporal-kuberoapp:80", "TEMPORAL_NAMESPACE": "default", "TEMPORAL_TASK_QUEUE": "episodes", "WORKER_ACTIVITY_CONCURRENCY": "8",
        # Every AI call goes to Rodium: no direct provider key is set. These models are allowed on the current key.
        "AI_PROVIDERS": "live", "RODIUM_API_KEY": rodium, "RODI_PER_USD": "565",
        "RODIUM_SCRIPT_MODEL": "anthropic/claude-opus-5-5", "RODIUM_CHECK_MODEL": "anthropic/claude-sonnet-5-5",
        "RODIUM_IMAGE_MODEL": "google/nano-banana-2-lite", "RODIUM_VIDEO_MODEL": "xai/grok-imagine-video-1-5-lite",
        "RODIUM_SPEECH_MODEL": "openai/gpt-4o-mini-tts", "RODIUM_TRANSCRIBE_MODEL": "openai/gpt-4o-transcribe-diarize",
        **{k: s[k] for k in ("CINETPAY_API_KEY", "CINETPAY_SITE_ID", "CINETPAY_SECRET_KEY", "RESEND_API_KEY", "EMAIL_FROM") if s.get(k)},
    }
    postgres = {
        "id": "kubero-operator", "kind": "KuberoAddonPostgres", "displayName": "PostgreSQL", "icon": "/img/addons/pgsql.svg", "env": [], "version": {"latest": "0.2.2"},
        "resourceDefinitions": {"KuberoAddonPostgres": {
            "apiVersion": "application.kubero.dev/v1alpha1", "kind": "KuberoAddonPostgres", "metadata": {"name": "studio-postgres"},
            "spec": {"postgres": {
                "image": {"tag": "17.6"}, "replicaCount": 1, "resources": {},
                "auth": {"enablePostgresUser": True, "postgresPassword": s["POSTGRES_ADMIN_PASSWORD"], "username": "talestudio", "password": s["POSTGRES_PASSWORD"], "database": "talestudio"},
                "persistence": {"enabled": True, "size": "10Gi", "storageClass": "local-path", "accessModes": ["ReadWriteOnce"]},
            }},
        }},
    }
    studio = app("studio", "node:22-bookworm-slim", 3000, "./deploy/kubero/run.sh", build="./deploy/kubero/build.sh", env=env, cpu="250m", mem="768Mi", limit="3Gi", host=HOST, health="/robots.txt", addons=[postgres], git=True)
    return {"storage": storage, "temporal": temporal, "studio": studio}


def main():
    status, body = call("POST", "/api/auth/login", {"username": "admin", "password": os.environ["KUBERO_PASSWORD"]})
    token = (body or {}).get("access_token") or sys.exit(f"login failed ({status})")
    _, pipelines = call("GET", "/api/pipelines", token=token)
    if PIPELINE not in [p["name"] for p in pipelines["items"]]:
        phases = [{"name": n, "enabled": n == PHASE, "context": "inClusterContext", "defaultEnvvars": [], "domain": ""} for n in ("review", "test", "stage", PHASE)]
        status, _ = call("POST", f"/api/pipelines/{PIPELINE}", {
            "pipelineName": PIPELINE, "domain": "", "reviewapps": False, "phases": phases, "buildpack": pipelines["items"][0]["buildpack"],
            "git": {"keys": {}, "repository": {"admin": False, "clone_url": "https://github.com/ptchabao/talestudio.git", "ssh_url": "git@github.com:ptchabao/talestudio.git"}, "webhook": {}},
            "registry": {"host": "", "username": "", "password": ""}, "dockerimage": "", "deploymentstrategy": "git", "buildstrategy": "plain", "resourceVersion": "", "access": {"teams": ["everyone"]},
        }, token)
        print(f"pipeline {PIPELINE}: created ({status})")
        if status >= 400:
            sys.exit(1)
    specs = apps(load_secrets())
    for key in sys.argv[1:] or list(specs):
        spec = specs[key]
        base = f"/api/apps/{PIPELINE}/{PHASE}"
        status, current = call("GET", f"{base}/{spec['name']}", token=token)
        version = (current or {}).get("metadata", {}).get("resourceVersion") if status == 200 else None
        if version:
            status, _ = call("PUT", f"{base}/{spec['name']}/{version}", spec, token)
        else:
            status, _ = call("POST", f"{base}/new", spec, token)
        print(f"{spec['name']}: {'updated' if version else 'created'} ({status})")
        if status >= 400:
            sys.exit(1)


main()
