# Build and publish the observability extension as a Lambda layer.
#
# The binary's filename IS the extension's registered name: Lambda discovers executables under
# /opt/extensions/ and matches the name the process sends to the Extensions API against it. Renaming
# the output without renaming the registration breaks discovery, so both derive from NAME here.
#
# arm64 only, on purpose: every function in this repo sets `provider.architecture: arm64`, so a
# second architecture would be dead weight and an extra thing to keep in sync.

NAME    ?= observability-extension
REGION  ?= eu-west-1
DIST    ?= dist
# No defaults: a layer published under a guessed project would move the wrong SSM parameter.
PROJECT       ?=
EMF_NAMESPACE ?=
SSM_PARAM ?= /$(PROJECT)/lambda/observability_extension/layer_arn
# Terraform's shared Lambda role (devops/terraform/infrastructure/src/lambda/iam.tf), present in every env.
SMOKE_ROLE ?= iam_for_lambda
# Pinned: an unpinned linter turns a new release into a red qa on an untouched package.
GOLANGCI_LINT ?= github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.12.2

# The opentelemetry-lambda Node layer this extension pairs with: upstream bytes, pinned by sha256, plus
# otel-layer/loader.mjs.patch. Unpatched, its import-in-the-middle hook wraps every module the handler
# imports, which measured ~1.9 s of Init and ~67 MB on every cold start (arthur, 2026-10-14).
OTEL_NAME      ?= opentelemetry-nodejs
OTEL_VERSION   ?= 0.23.0
OTEL_URL       ?= https://github.com/open-telemetry/opentelemetry-lambda/releases/download/layer-nodejs/$(OTEL_VERSION)/opentelemetry-nodejs-layer.zip
OTEL_SHA256    ?= f4ee5180e93eaafb006a8f11c6932edf9067283643ae7618b9e6d9d3ad98f5b7
OTEL_SSM_PARAM ?= /$(PROJECT)/lambda/opentelemetry_nodejs/layer_arn

.PHONY: build zip publish smoke clean test check otel-zip otel-publish otel-smoke

build:
	@test -n "$(EMF_NAMESPACE)" || { echo "EMF_NAMESPACE is required, e.g. make build EMF_NAMESPACE=AcmeObservability/Extension" >&2; exit 2; }
	# CGO off so the binary is fully static — the Lambda runtime image is not guaranteed to carry
	# the shared libraries a dynamically linked build would want. -trimpath and -buildvcs=false make
	# the bytes depend on the source alone, which `publish` relies on to skip an unchanged binary.
	GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags="-s -w -X main.emfNamespace=$(EMF_NAMESPACE)" -o $(DIST)/extensions/$(NAME) .

zip: build
	cd $(DIST) && zip -qr $(NAME).zip extensions

# Publishes a new layer version AND records its ARN in SSM, because serverless reads the ARN from
# there (packages/serverless-config/serverless.common.yml `custom.obs.<stage>.layers`). Doing both in one
# target is deliberate: a publish that does not update the parameter leaves every deploy pinned to
# the previous version, silently.
#
# Runs on every deploy (`.github/workflows/_publish-observability-extension-jobs.yml`, between terraform
# and the services), so it is a no-op when the binary is unchanged: the layer description carries the
# binary's sha256, and a match with the version SSM points at reuses that ARN. A fresh version on every
# deploy would change every function's configuration and cold-start the whole fleet.
#
# A new version is smoke-invoked BEFORE SSM moves to it, and deleted if the smoke fails: an extension
# that never registers fails Init for every function it is attached to, so it must not reach one.
#
# Emits the ARN as its LAST line of stdout; the CI job depends on that (`make -s publish | tail -n 1`).
publish: zip
	@set -eu; \
	test -n "$(PROJECT)" || { echo "PROJECT is required, e.g. make publish PROJECT=acme EMF_NAMESPACE=AcmeObservability/Extension" >&2; exit 2; }; \
	WANT_EMF_NAMESPACE="$(EMF_NAMESPACE)" go test -ldflags "-X $$(go list -m).emfNamespace=$(EMF_NAMESPACE)" -run TestNamespaceInjected ./... >&2; \
	test "$$(grep -a -c '$(EMF_NAMESPACE)' $(DIST)/extensions/$(NAME))" -ge 1 || { echo "namespace $(EMF_NAMESPACE) not found in the binary" >&2; exit 1; }; \
	SHA=$$(shasum -a 256 $(DIST)/extensions/$(NAME) | cut -d' ' -f1); \
	CURRENT=$$(aws ssm get-parameter --name $(SSM_PARAM) --region $(REGION) --query Parameter.Value --output text 2>/dev/null || true); \
	if [ -n "$$CURRENT" ] && aws lambda get-layer-version-by-arn --arn "$$CURRENT" --region $(REGION) \
		--query Description --output text 2>/dev/null | grep -q "sha256:$$SHA"; then \
		echo "unchanged (sha256:$$SHA), keeping the current version" >&2; \
		echo "$$CURRENT"; exit 0; \
	fi; \
	ARN=$$(aws lambda publish-layer-version \
		--layer-name $(NAME) \
		--zip-file fileb://$(DIST)/$(NAME).zip \
		--compatible-architectures arm64 \
		--compatible-runtimes nodejs24.x nodejs22.x \
		--description "First-party telemetry transport, Firehose after the response. sha256:$$SHA" \
		--region $(REGION) \
		--query 'LayerVersionArn' --output text); \
	if ! $(MAKE) -s smoke LAYER_ARN="$$ARN" >&2; then \
		aws lambda delete-layer-version --layer-name $(NAME) --version-number "$${ARN##*:}" --region $(REGION) || true; \
		echo "smoke failed: deleted $$ARN, $(SSM_PARAM) left on $${CURRENT:-<unset>}" >&2; exit 1; \
	fi; \
	aws ssm put-parameter --name $(SSM_PARAM) --value "$$ARN" --type String --overwrite --region $(REGION) >/dev/null; \
	echo "$$ARN"

# Invokes a throwaway function carrying LAYER_ARN and fails unless the extension registered and its
# receiver accepted a record. The function is removed on every exit path. Its logs go to one shared group
# kept for a day — deleting a per-run group races Lambda's late log delivery, which recreates it.
smoke:
	@set -eu; \
	test -n "$(LAYER_ARN)" || { echo "usage: make smoke LAYER_ARN=<arn>" >&2; exit 2; }; \
	FN=$(NAME)-smoke-$$(date +%s); \
	ACCOUNT=$$(aws sts get-caller-identity --query Account --output text); \
	rm -f $(CURDIR)/$(DIST)/smoke.zip; \
	(cd smoke && zip -q $(CURDIR)/$(DIST)/smoke.zip index.mjs); \
	LOGS=/aws/lambda/$(NAME)-smoke; \
	aws logs create-log-group --log-group-name "$$LOGS" --region $(REGION) 2>/dev/null || true; \
	aws logs put-retention-policy --log-group-name "$$LOGS" --retention-in-days 1 --region $(REGION); \
	trap 'aws lambda delete-function --function-name "$$FN" --region $(REGION) >/dev/null 2>&1 || true' EXIT; \
	aws lambda create-function --function-name "$$FN" --runtime nodejs24.x --architectures arm64 \
		--handler index.handler --timeout 15 --memory-size 256 \
		--role "arn:aws:iam::$$ACCOUNT:role/$(SMOKE_ROLE)" --layers "$(LAYER_ARN)" \
		--logging-config "LogFormat=Text,LogGroup=$$LOGS" \
		--zip-file fileb://$(CURDIR)/$(DIST)/smoke.zip --region $(REGION) >/dev/null; \
	aws lambda wait function-active-v2 --function-name "$$FN" --region $(REGION); \
	ERR=$$(aws lambda invoke --function-name "$$FN" --region $(REGION) --cli-read-timeout 60 \
		--query FunctionError --output text $(CURDIR)/$(DIST)/smoke-out.json); \
	OUT=$$(cat $(CURDIR)/$(DIST)/smoke-out.json); \
	if [ "$$ERR" != "None" ] || ! printf '%s' "$$OUT" | grep -qF '\"accepted\":1'; then \
		echo "smoke FAILED for $(LAYER_ARN): error=$$ERR response=$$OUT (logs: $$LOGS)" >&2; exit 1; \
	fi; \
	echo "smoke ok: $(LAYER_ARN)" >&2

otel-zip:
	@set -eu; \
	rm -rf $(DIST)/otel-layer; mkdir -p $(DIST)/otel-layer; \
	curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 -o $(DIST)/otel-upstream.zip "$(OTEL_URL)"; \
	echo "$(OTEL_SHA256)  $(DIST)/otel-upstream.zip" | shasum -a 256 -c - >/dev/null; \
	unzip -q $(DIST)/otel-upstream.zip -d $(DIST)/otel-layer; \
	patch -s -p1 -d $(DIST)/otel-layer < otel-layer/loader.mjs.patch; \
	rm -f $(DIST)/$(OTEL_NAME).zip; \
	cd $(DIST)/otel-layer && zip -qrX ../$(OTEL_NAME).zip .

# Same contract as `publish`: no-op while SSM already points at a version built from this upstream sha and
# this patch (the description carries both, the zip's own bytes are not reproducible), smoke before SSM
# moves, delete on a failed smoke, ARN as the LAST stdout line. The upstream zip is fetched only past the
# no-op check: GitHub release downloads 504 from Actions runners for long stretches (run 42468363035).
otel-publish:
	@set -eu; \
	test -n "$(PROJECT)" || { echo "PROJECT is required, e.g. make otel-publish PROJECT=acme" >&2; exit 2; }; \
	PATCH_SHA=$$(shasum -a 256 otel-layer/loader.mjs.patch | cut -d' ' -f1); \
	KEY="upstream:$(OTEL_SHA256) patch:$$PATCH_SHA"; \
	CURRENT=$$(aws ssm get-parameter --name $(OTEL_SSM_PARAM) --region $(REGION) --query Parameter.Value --output text 2>/dev/null || true); \
	if [ -n "$$CURRENT" ] && aws lambda get-layer-version-by-arn --arn "$$CURRENT" --region $(REGION) \
		--query Description --output text 2>/dev/null | grep -qF "$$KEY"; then \
		echo "unchanged ($$KEY), keeping the current version" >&2; \
		echo "$$CURRENT"; exit 0; \
	fi; \
	$(MAKE) -s otel-zip >&2; \
	ARN=$$(aws lambda publish-layer-version \
		--layer-name $(OTEL_NAME) \
		--zip-file fileb://$(DIST)/$(OTEL_NAME).zip \
		--compatible-architectures arm64 \
		--compatible-runtimes nodejs24.x nodejs22.x \
		--description "opentelemetry-lambda layer-nodejs $(OTEL_VERSION), handler-scoped IITM hook. $$KEY" \
		--region $(REGION) \
		--query 'LayerVersionArn' --output text); \
	if ! $(MAKE) -s otel-smoke LAYER_ARN="$$ARN" >&2; then \
		aws lambda delete-layer-version --layer-name $(OTEL_NAME) --version-number "$${ARN##*:}" --region $(REGION) || true; \
		echo "otel smoke failed: deleted $$ARN, $(OTEL_SSM_PARAM) left on $${CURRENT:-<unset>}" >&2; exit 1; \
	fi; \
	aws ssm put-parameter --name $(OTEL_SSM_PARAM) --value "$$ARN" --type String --overwrite --region $(REGION) >/dev/null; \
	echo "$$ARN"

# Fails unless instrumentation-aws-lambda opened the invocation span around an ESM handler — the one thing
# the scoped hook can break while every other instrumentation keeps working — and instrumentation-http
# opened a client span for the handler's loopback request (http is meant to work without the hook).
otel-smoke:
	@set -eu; \
	test -n "$(LAYER_ARN)" || { echo "usage: make otel-smoke LAYER_ARN=<arn>" >&2; exit 2; }; \
	FN=$(OTEL_NAME)-smoke-$$(date +%s); \
	ACCOUNT=$$(aws sts get-caller-identity --query Account --output text); \
	rm -f $(CURDIR)/$(DIST)/otel-smoke.zip; \
	(cd smoke && zip -q $(CURDIR)/$(DIST)/otel-smoke.zip otel.mjs otel-setup.mjs); \
	LOGS=/aws/lambda/$(NAME)-smoke; \
	aws logs create-log-group --log-group-name "$$LOGS" --region $(REGION) 2>/dev/null || true; \
	aws logs put-retention-policy --log-group-name "$$LOGS" --retention-in-days 1 --region $(REGION); \
	trap 'aws lambda delete-function --function-name "$$FN" --region $(REGION) >/dev/null 2>&1 || true' EXIT; \
	aws lambda create-function --function-name "$$FN" --runtime nodejs24.x --architectures arm64 \
		--handler otel.handler --timeout 15 --memory-size 256 \
		--role "arn:aws:iam::$$ACCOUNT:role/$(SMOKE_ROLE)" --layers "$(LAYER_ARN)" \
		--environment '{"Variables":{"AWS_LAMBDA_EXEC_WRAPPER":"/opt/otel-handler","NODE_OPTIONS":"--import /var/task/otel-setup.mjs","OTEL_METRICS_EXPORTER":"none","OTEL_LOGS_EXPORTER":"none"}}' \
		--logging-config "LogFormat=Text,LogGroup=$$LOGS" \
		--zip-file fileb://$(CURDIR)/$(DIST)/otel-smoke.zip --region $(REGION) >/dev/null; \
	aws lambda wait function-active-v2 --function-name "$$FN" --region $(REGION); \
	ERR=$$(aws lambda invoke --function-name "$$FN" --region $(REGION) --cli-read-timeout 60 \
		--query FunctionError --output text $(CURDIR)/$(DIST)/otel-smoke-out.json); \
	OUT=$$(cat $(CURDIR)/$(DIST)/otel-smoke-out.json); \
	if [ "$$ERR" != "None" ] || ! printf '%s' "$$OUT" | grep -qF 'instrumentation-aws-lambda' \
		|| ! printf '%s' "$$OUT" | grep -qF '@opentelemetry/instrumentation-http'; then \
		echo "otel smoke FAILED for $(LAYER_ARN): error=$$ERR response=$$OUT (logs: $$LOGS)" >&2; exit 1; \
	fi; \
	echo "otel smoke ok: $(LAYER_ARN)" >&2

test:
	go test ./...

# The gate `pnpm qa` runs (scripts/aiops-checks/check.sh); deploys publish without tests. An unhandled
# slip here is an exit, which Lambda reads as extension failure and recycles every attached function's
# execution environment. The cross-build catches code that only compiles for the host.
check:
	go vet ./...
	go test -race ./...
	CGO_ENABLED=0 go run $(GOLANGCI_LINT) run ./...
	GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -o /dev/null .

clean:
	rm -rf $(DIST)
