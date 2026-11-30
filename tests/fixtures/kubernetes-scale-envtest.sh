#!/usr/bin/env bash
# Run inside the network-isolated fixture container documented in k8s scaling guide.
set -euo pipefail
umask 077
[[ -f /.dockerenv && -r /fixture/envtest.tgz && ! -d /sys/class/net/eth0 ]]
work="$(mktemp -d)"
cd "$work"
unset KUBECONFIG
export HOME="$work"
printf '%s  %s\n' '445b4dd543963744925fffd5225413d852821442b244db710057abc3a98cf5a1e139a43b4b97949010360a19a8ffab4971db97daba60d72ddf1cc260cbfe3844' /fixture/envtest.tgz | sha512sum -c -
tar -xzf /fixture/envtest.tgz
export PATH="$work/controller-tools/envtest:$PATH"
openssl req -x509 -newkey rsa:2048 -nodes -keyout tls.key -out tls.crt -days 1 -subj '/CN=localhost' -addext 'subjectAltName=IP:127.0.0.1,DNS:localhost' >/dev/null 2>&1
openssl genrsa -out sa.key 2048 >/dev/null 2>&1
openssl rsa -in sa.key -pubout -out sa.pub >/dev/null 2>&1
token="$(openssl rand -hex 32)"
printf '%s,fixture-admin,fixture-admin,system:masters\n' "$token" > tokens.csv
printf '%s' "$token" > bearer
export NODE_EXTRA_CA_CERTS="$work/tls.crt"
etcd --data-dir "$work/etcd" >etcd.log 2>&1 &
etcd_pid=$!
kube-apiserver --etcd-servers=http://127.0.0.1:2379 --bind-address=127.0.0.1 --advertise-address=127.0.0.1 --secure-port=6443 --tls-cert-file=tls.crt --tls-private-key-file=tls.key --cert-dir="$work/certs" --token-auth-file=tokens.csv --authorization-mode=RBAC --service-cluster-ip-range=10.96.0.0/24 --service-account-key-file=sa.pub --service-account-signing-key-file=sa.key --service-account-issuer=https://kubernetes.default.svc >api.log 2>&1 &
api_pid=$!
trap 'kill "$api_pid" "$etcd_pid" 2>/dev/null || true' EXIT
k=(kubectl --kubeconfig=/dev/null --server=https://127.0.0.1:6443 --certificate-authority="$work/tls.crt" --token="$token")
for _ in $(seq 1 60); do
  if "${k[@]}" get --raw=/readyz >/dev/null 2>&1; then break; fi
  if ! kill -0 "$api_pid" 2>/dev/null; then tail -20 api.log >&2; exit 1; fi
  sleep 1
done
"${k[@]}" get --raw=/readyz
"${k[@]}" create namespace pilot
"${k[@]}" -n pilot create deployment checkout --image=registry.k8s.io/pause:3.10 --replicas=1
node /suite/tests/fixtures/kubernetes-scale-envtest.mjs "$work/bearer"