{{/* The release's full name, used to name every object. */}}
{{- define "chainwright.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 50 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 50 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{/* Labels on every object. Call with (dict "root" $ "component" "api"). */}}
{{- define "chainwright.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version | replace "+" "_" }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
app.kubernetes.io/version: {{ .root.Chart.AppVersion | quote }}
{{ include "chainwright.selectorLabels" . }}
{{- end -}}

{{- define "chainwright.selectorLabels" -}}
app.kubernetes.io/name: {{ .root.Chart.Name }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{/* An image reference. Call with (dict "root" $ "name" "api"). */}}
{{- define "chainwright.image" -}}
{{- $registry := .root.Values.image.registry | trimSuffix "/" -}}
{{- $tag := .root.Values.image.tag | default .root.Chart.AppVersion -}}
{{- if $registry -}}
{{- printf "%s/chainwright/%s:%s" $registry .name $tag -}}
{{- else -}}
{{- printf "chainwright/%s:%s" .name $tag -}}
{{- end -}}
{{- end -}}

{{- define "chainwright.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- .Values.serviceAccount.name | default (include "chainwright.fullname" .) -}}
{{- else -}}
{{- .Values.serviceAccount.name | default "default" -}}
{{- end -}}
{{- end -}}

{{/* The Secret holding passwords and keys: the one you made, or the one the chart makes from secrets.values. */}}
{{- define "chainwright.secretName" -}}
{{- if .Values.secrets.existingSecret -}}
{{- .Values.secrets.existingSecret -}}
{{- else -}}
{{- include "chainwright.fullname" . -}}
{{- end -}}
{{- end -}}

{{/* An env entry read from the secret. Call with (dict "root" $ "name" "CW_DB_PASSWORD" "key" "db-password" "optional" false). */}}
{{- define "chainwright.secretEnv" -}}
- name: {{ .name }}
  valueFrom:
    secretKeyRef:
      name: {{ include "chainwright.secretName" .root }}
      key: {{ .key }}
      {{- if .optional }}
      optional: true
      {{- end }}
{{- end -}}

{{- define "chainwright.sharedClaimName" -}}
{{- .Values.sharedStorage.existingClaim | default (printf "%s-shared" (include "chainwright.fullname" .)) -}}
{{- end -}}

{{/*
Where each service is. With trial.enabled, a setting left empty points at the small in-chart service instead.
*/}}
{{- define "chainwright.postgresHost" -}}
{{- .Values.postgres.host | default (and .Values.trial.enabled (printf "%s-postgres" (include "chainwright.fullname" .))) | default "" -}}
{{- end -}}

{{- define "chainwright.temporalAddress" -}}
{{- .Values.temporal.address | default (and .Values.trial.enabled (printf "%s-temporal:7233" (include "chainwright.fullname" .))) | default "" -}}
{{- end -}}

{{- define "chainwright.storageEndpoint" -}}
{{- .Values.storage.endpoint | default (and .Values.trial.enabled (printf "http://%s-storage:8333" (include "chainwright.fullname" .))) | default "" -}}
{{- end -}}

{{- define "chainwright.storagePublicEndpoint" -}}
{{- .Values.storage.publicEndpoint | default (and .Values.trial.enabled (not .Values.storage.endpoint) .Values.trial.storageUrl) | default "" -}}
{{- end -}}

{{- define "chainwright.oidcIssuer" -}}
{{- .Values.oidc.issuer | default (and .Values.trial.enabled (printf "%s/realms/chainwright" (trimSuffix "/" .Values.trial.keycloakUrl))) | default "" -}}
{{- end -}}

{{- define "chainwright.oidcInternalIssuer" -}}
{{- .Values.oidc.internalIssuer | default (and .Values.trial.enabled (not .Values.oidc.issuer) (printf "http://%s-keycloak:8080/realms/chainwright" (include "chainwright.fullname" .))) | default "" -}}
{{- end -}}

{{- define "chainwright.studioUrl" -}}
{{- .Values.studio.url | default (and .Values.trial.enabled "http://localhost:3001") | default "" -}}
{{- end -}}

{{/*
Temporal's address as KEDA reaches it. KEDA runs in its own namespace, so a short service name (no dot in the host)
gets the release's namespace added.
*/}}
{{- define "chainwright.kedaTemporalEndpoint" -}}
{{- $address := include "chainwright.temporalAddress" . -}}
{{- $parts := splitList ":" $address -}}
{{- $host := first $parts -}}
{{- if contains "." $host -}}
{{- $address -}}
{{- else -}}
{{- printf "%s.%s.svc%s" $host .Release.Namespace (ternary (printf ":%s" (last $parts)) "" (gt (len $parts) 1)) -}}
{{- end -}}
{{- end -}}

{{/* Required settings, checked once with plain messages. */}}
{{- define "chainwright.validate" -}}
{{- $missing := list -}}
{{- if not (include "chainwright.postgresHost" .) }}{{ $missing = append $missing "postgres.host (your PostgreSQL server's address)" }}{{ end -}}
{{- if not (include "chainwright.temporalAddress" .) }}{{ $missing = append $missing "temporal.address (your Temporal frontend, as host:port)" }}{{ end -}}
{{- if not (include "chainwright.storageEndpoint" .) }}{{ $missing = append $missing "storage.endpoint (your S3-compatible storage for evidence)" }}{{ end -}}
{{- if not (include "chainwright.oidcIssuer" .) }}{{ $missing = append $missing "oidc.issuer (the realm people sign in with)" }}{{ end -}}
{{- if and .Values.studio.enabled (not (include "chainwright.studioUrl" .)) }}{{ $missing = append $missing "studio.url (the address people open the studio at)" }}{{ end -}}
{{- if not (or .Values.secrets.existingSecret .Values.secrets.values) }}{{ $missing = append $missing "secrets.existingSecret (the name of a Secret with Chainwright's passwords and keys, listed in values.yaml; or secrets.values to try the chart without one)" }}{{ end -}}
{{- if $missing -}}
{{- fail (printf "Chainwright needs these settings: %s. Set them in your values file, or set trial.enabled to try it with services inside the chart; see docs/operations/kubernetes.md." (join "; " $missing)) -}}
{{- end -}}
{{- if and .Values.trial.enabled (not .Values.secrets.existingSecret) (not (hasKey .Values.secrets.values "keycloak-admin-password")) (not .Values.oidc.issuer) -}}
{{- fail "trial.enabled starts Keycloak, which needs an admin password: add keycloak-admin-password to secrets.values (or to your Secret)." -}}
{{- end -}}
{{- if not (has .Values.flowSecrets.provider (list "folder" "vault" "aws")) -}}
{{- fail (printf "flowSecrets.provider is %q; set it to folder, vault or aws." .Values.flowSecrets.provider) -}}
{{- end -}}
{{- if and (eq .Values.flowSecrets.provider "vault") (not .Values.flowSecrets.vault.address) -}}
{{- fail "flowSecrets.provider is vault, but flowSecrets.vault.address is not set. Set it to Vault's address, for example https://vault.example.com:8200." -}}
{{- end -}}
{{- if and (eq .Values.flowSecrets.provider "aws") (not .Values.flowSecrets.aws.region) -}}
{{- fail "flowSecrets.provider is aws, but flowSecrets.aws.region is not set. Set it to the secret's region, for example eu-west-1." -}}
{{- end -}}
{{- if not (has .Values.api.runExecutor (list "temporal" "in-process")) -}}
{{- fail (printf "api.runExecutor is %q; set it to temporal or in-process." .Values.api.runExecutor) -}}
{{- end -}}
{{- $queues := list "flows" "api" "web" "telco" "mobile" "perf" -}}
{{- $names := list -}}
{{- range .Values.orchestrator.workers -}}
{{- if not .name -}}
{{- fail "orchestrator.workers has a worker without a name; give each worker a name, such as web." -}}
{{- end -}}
{{- if not (regexMatch "^[a-z0-9]([-a-z0-9]{0,30}[a-z0-9])?$" (toString .name)) -}}
{{- fail (printf "orchestrator.workers has a worker named %q; use lowercase letters, digits and dashes (at most 32)." (toString .name)) -}}
{{- end -}}
{{- if has .name $names -}}
{{- fail (printf "orchestrator.workers has two workers named %q; give each its own name." .name) -}}
{{- end -}}
{{- $names = append $names .name -}}
{{- with .autoscaling -}}
{{- $min := int (.minReplicas | default 0) -}}
{{- $max := int (.maxReplicas | default 5) -}}
{{- if or (lt $min 0) (lt $max 1) (gt $min $max) -}}
{{- fail (printf "orchestrator.workers has autoscaling for a worker with minReplicas %d and maxReplicas %d; use a minReplicas from 0 to maxReplicas, and a maxReplicas of at least 1." $min $max) -}}
{{- end -}}
{{- end -}}
{{- range .queues -}}
{{- if not (has . $queues) -}}
{{- fail (printf "orchestrator.workers has the queue %q; use any of: %s." . (join ", " $queues)) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/* Database settings, shared by the API and the workers. */}}
{{- define "chainwright.dbEnv" -}}
- name: CW_DB_HOST
  value: {{ include "chainwright.postgresHost" . | quote }}
- name: CW_DB_PORT
  value: {{ .Values.postgres.port | quote }}
- name: CW_DB_NAME
  value: {{ .Values.postgres.database | quote }}
- name: CW_DB_USER
  value: {{ .Values.postgres.user | quote }}
{{ include "chainwright.secretEnv" (dict "root" . "name" "CW_DB_PASSWORD" "key" "db-password") }}
- name: CW_TEMPORAL_ADDRESS
  value: {{ include "chainwright.temporalAddress" . | quote }}
- name: CW_TEMPORAL_NAMESPACE
  value: {{ .Values.temporal.namespace | quote }}
{{- end -}}

{{/* Evidence storage, shared by the API and the workers. */}}
{{- define "chainwright.storageEnv" -}}
- name: CW_ARTIFACTS_ENDPOINT
  value: {{ include "chainwright.storageEndpoint" . | quote }}
{{- with include "chainwright.storagePublicEndpoint" . }}
- name: CW_ARTIFACTS_PUBLIC_ENDPOINT
  value: {{ . | quote }}
{{- end }}
- name: CW_ARTIFACTS_BUCKET
  value: {{ .Values.storage.bucket | quote }}
- name: CW_ARTIFACTS_REGION
  value: {{ .Values.storage.region | quote }}
- name: CW_ARTIFACTS_LINK_SECONDS
  value: {{ .Values.storage.linkSeconds | quote }}
{{ include "chainwright.secretEnv" (dict "root" . "name" "CW_ARTIFACTS_ACCESS_KEY" "key" "storage-access-key") }}
{{ include "chainwright.secretEnv" (dict "root" . "name" "CW_ARTIFACTS_SECRET_KEY" "key" "storage-secret-key") }}
{{- end -}}

{{/* The gateway's address and token, for the API and the workers. */}}
{{- define "chainwright.gatewayEnv" -}}
{{- if .Values.llmGateway.enabled }}
- name: CW_GATEWAY_URL
  value: {{ printf "http://%s-llm-gateway:8090" (include "chainwright.fullname" .) | quote }}
{{ include "chainwright.secretEnv" (dict "root" . "name" "CW_GATEWAY_TOKEN" "key" "gateway-token") }}
{{- end }}
{{- end -}}

{{/* Flow folder and checkouts on the shared volume, and flow secrets as files. */}}
{{- define "chainwright.sharedEnv" -}}
- name: CW_FLOWS_ROOT
  value: /data/flows
- name: CW_REPOS_DIR
  value: /data/repos
{{- $fs := .Values.flowSecrets }}
{{- if eq $fs.provider "vault" }}
- name: CW_SECRETS_PROVIDER
  value: vault
- name: CW_VAULT_ADDR
  value: {{ $fs.vault.address | quote }}
- name: CW_VAULT_MOUNT
  value: {{ $fs.vault.mount | quote }}
- name: CW_VAULT_PATH
  value: {{ $fs.vault.path | quote }}
{{- with $fs.vault.namespace }}
- name: CW_VAULT_NAMESPACE
  value: {{ . | quote }}
{{- end }}
{{- if $fs.vault.tokenFile }}
- name: CW_VAULT_TOKEN_FILE
  value: {{ $fs.vault.tokenFile | quote }}
{{- else }}
{{ include "chainwright.secretEnv" (dict "root" . "name" "CW_VAULT_TOKEN" "key" "vault-token") }}
{{- end }}
{{- else if eq $fs.provider "aws" }}
- name: CW_SECRETS_PROVIDER
  value: aws
- name: CW_AWS_REGION
  value: {{ $fs.aws.region | quote }}
- name: CW_AWS_SECRET_ID
  value: {{ $fs.aws.secretId | quote }}
{{- with $fs.aws.endpoint }}
- name: CW_AWS_SECRETS_ENDPOINT
  value: {{ . | quote }}
{{- end }}
{{- else if $fs.existingSecret }}
- name: CW_SECRETS_DIR
  value: /run/chainwright/secrets
{{- end }}
{{- end -}}

{{- define "chainwright.sharedVolumes" -}}
- name: shared
  persistentVolumeClaim:
    claimName: {{ include "chainwright.sharedClaimName" . }}
{{- if and (eq .Values.flowSecrets.provider "folder") .Values.flowSecrets.existingSecret }}
- name: flow-secrets
  secret:
    secretName: {{ .Values.flowSecrets.existingSecret }}
{{- end }}
- name: tmp
  emptyDir: {}
{{- end -}}

{{/* Call with (dict "root" $ "readOnly" true). */}}
{{- define "chainwright.sharedMounts" -}}
- name: shared
  mountPath: /data
  {{- if .readOnly }}
  readOnly: true
  {{- end }}
{{- if and (eq .root.Values.flowSecrets.provider "folder") .root.Values.flowSecrets.existingSecret }}
- name: flow-secrets
  mountPath: /run/chainwright/secrets
  readOnly: true
{{- end }}
- name: tmp
  mountPath: /tmp
{{- end -}}

{{/* Pod-level settings. Call with (dict "root" $ "pod" .Values.api). */}}
{{- define "chainwright.podSpec" -}}
serviceAccountName: {{ include "chainwright.serviceAccountName" .root }}
automountServiceAccountToken: false
{{- with .root.Values.imagePullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
securityContext:
  {{- toYaml .root.Values.podSecurityContext | nindent 2 }}
{{- with .pod.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .pod.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .pod.affinity }}
affinity:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{- define "chainwright.podAnnotations" -}}
{{- $annotations := merge (dict) .root.Values.podAnnotations -}}
{{- if and (not .root.Values.secrets.existingSecret) .root.Values.secrets.values -}}
{{- $_ := set $annotations "checksum/secret" (toJson .root.Values.secrets.values | sha256sum) -}}
{{- end -}}
{{- with .extra }}{{ $annotations = merge $annotations . }}{{ end -}}
{{- with $annotations }}
annotations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{/* studio.signInProviders as CW_STUDIO_SIGN_IN_PROVIDERS: alias=Name, comma-separated (ADR 0070). */}}
{{- define "chainwright.signInProviders" -}}
{{- $items := list -}}
{{- range . -}}
{{- if not .alias -}}{{- fail "Each of studio.signInProviders needs an alias: the identity provider's alias in Keycloak." -}}{{- end -}}
{{- $items = append $items (printf "%s=%s" .alias (default .alias .name)) -}}
{{- end -}}
{{- join "," $items -}}
{{- end -}}
