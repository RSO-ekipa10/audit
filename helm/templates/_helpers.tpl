{{/* Name of every object in the release. */}}
{{- define "audit.fullname" -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Pod selector labels. Selectors are immutable: never change these after the first install. */}}
{{- define "audit.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/* Common labels. */}}
{{- define "audit.labels" -}}
{{ include "audit.selectorLabels" . }}
app.kubernetes.io/version: {{ .Values.image.tag | trunc 63 | trimSuffix "-" | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{/* Where the runtime ConfigMap is mounted, as a directory. */}}
{{- define "audit.runtimeDir" -}}
/etc/audit/runtime
{{- end -}}

{{/* Restricted container security context, shared by every container. */}}
{{- define "audit.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: ["ALL"]
{{- end -}}

{{/* The port of a URL, the scheme's own when it names none. */}}
{{- define "audit.portOf" -}}
{{- $url := urlParse . -}}
{{- regexFind "[0-9]+$" (regexFind ":[0-9]+$" $url.host) | default (ternary "443" "80" (eq $url.scheme "https")) -}}
{{- end -}}

{{/* What a version has to do, asked at the address in the shell variable api: it is ready, and its API refuses a request
without a token. */}}
{{- define "audit.smokeTest" -}}
echo "ready";     wget -q -T 5 -O - "$api{{ .Values.probes.readiness.path }}"
echo "protected"; wget -T 5 -S -O /dev/null "$api/v1/audit" 2>&1 | grep 'HTTP/1.1 401'
{{- end -}}

{{/* Argo CD makes a canary object in this wave of the sync and removes it once the version is in. One that has failed stays
until the next sync, to be looked at. */}}
{{- define "audit.canaryHook" -}}
argocd.argoproj.io/hook: Sync
argocd.argoproj.io/sync-wave: {{ . | quote }}
argocd.argoproj.io/hook-delete-policy: BeforeHookCreation,HookSucceeded
{{- end -}}
