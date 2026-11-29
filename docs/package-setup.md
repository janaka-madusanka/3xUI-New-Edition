# Package setup wizard

Open **Inbounds → Package setup** in this custom panel build. The presets transcribe the supplied *Available packages, their SNI and port.pdf*. They are connection hints, not guarantees of carrier compatibility, activation, pricing or speed limits. Repeated tables in the PDF are not duplicated.

## Workflow

1. Select packages and enter the public server hostname, the certificate verification hostname and an existing local VLESS/TLS certificate template. The template must have a file-backed server certificate; no clients, TLS ECH keys or insecure verification flags are copied.
2. Choose the public ports and the internal port range. PDF defaults are 443, 2096, 8080 and 80. Port overrides are test values and do not guarantee package compatibility. The wizard detects conflicts with the current panel URL's port; separately inspect server listeners with `sudo ss -lntp`, especially panel/subscription/SSH listeners. A reverse proxy can hide the panel's real port.
3. Review the plan. Matching port/routing names are grouped, including overlaps in SNI alternatives. All 15 presets yield 10 routes when XHTTP is included. Different clients on a shared inbound still have separate quotas and expiry. The wizard cannot distinguish two carrier packages using the exact same public port and SNI.
4. Save disabled, localhost-only inbounds and their Hosts entries. No client accounts are created. Public address/port, SNI and certificate verification name are written both to external-proxy share metadata and Hosts, covering copied links, QR content and backend subscriptions. AllowInsecure remains false; client apps must support `verifyPeerCertByName` (`vcn`) or another verified-certificate configuration.
5. Download the Nginx TLS stream config, optional HTTP config, non-secret manifest and setup/rollback instructions. Review and merge them into the server configuration. If Nginx already has a `stream` block, merge routes into that block: do not include a second block. Preserve existing routes and resolve listener conflicts before reloading. Manual export does not change the server. Automatic mode uses the installed fixed-command helper described below; AWS security groups are unchanged.
6. Validate with `sudo nginx -t`, reload only on success, open only public ports in the firewall, then acknowledge routing installation and enable the saved inbounds. Attach clients using the normal Clients page.
7. Test each client and compare carrier package and anytime balances independently.

## Port 80 / XHTTP

The PDF specifically requires admin preparation. This preset is opt-in and uses HTTP Host routing (`wom.co`) and `/nexa-packages`, not TLS SNI routing. Select a separately prepared local VLESS/XHTTP template with native VLESS encryption and no TLS. Current Xray requires secure encryption for this plaintext transport. The template's encryption/decryption pair is reused on the same server, with an empty client list. No key material is included in routing downloads. The wizard cannot infer those cryptographic keys from a hostname and port.

## Existing inbounds and interrupted batches

Only the local panel is supported; remote nodes are excluded. Existing inbounds, clients, quotas and expiry are never migrated or overwritten automatically. Before writing, the whole batch is validated. Creation proceeds sequentially and stops on the first error, displaying the inbound ID if it was already saved. Click **Refresh plan / resume partial setup** before retrying. Deterministic managed tags find existing drafts; changed listeners, advertised endpoints or conflicting Hosts require manual review instead of being overwritten. Refresh after a lost HTTP response so an already committed inbound can be reused. Keep the original selection when resuming a partial batch.

Activation is separate and idempotent. A failure can leave some newly created inbounds enabled; retry after checking routing. Roll back by disabling only new wizard inbounds, restoring the previous Nginx configuration, validating and reloading. Never restore or delete the whole database just to undo routing changes. Remove drafts manually only after confirming they have no attached clients.

## Validation

Frontend unit tests cover grouping, port allocation, panel conflicts, encrypted XHTTP preparation, secure share URLs, Nginx generation and resumable failures. Component tests cover preview without writes, certificate gating, duplicate-click protection, disabled drafts and explicit activation acknowledgement. Creation uses existing authenticated/CSRF-protected inbound and Hosts endpoints. Automatic routing uses the separate opt-in, owner-checked endpoint described below.


## Automatic routing (one-time server preparation)

The cloned backend now exposes `POST /panel/api/inbounds/packageRouting/apply` through the normal session/admin-token authentication and CSRF checks. Restricted monitor/node tokens are not granted this route. Only local, owned, wizard-managed VLESS inbounds are accepted. Internal ports are read from the database rather than trusted from the browser; saved public endpoint and transport/SNI must match. Actual panel/subscription ports are reserved.

The wizard offers **Apply routing & enable automatically** after drafts are saved. It applies routing first and enables inbounds only after success. A routing failure never starts the activation loop. An activation failure can leave a subset of the new inbounds enabled; retry after checking the response. AWS security-group rules are not changed by this feature.

On Linux, install Python 3, Nginx and its stream module, then run `sudo sh scripts/package-routing/install.sh` from the deployed clone. The installer copies a root-owned helper to `/usr/local/libexec/3x-ui-package-routing`. On a fresh Nginx setup it creates managed TLS/HTTP config files and validates/reloads them. It refuses existing stream configurations: a server with the earlier manual `nexa-sni-test.conf` needs a one-time reviewed migration preserving those routes first. Do not remove the existing stream router blindly. The helper must run under a root-owned Linux panel service; the web API never accepts shell commands, file paths or arbitrary upstream IPs.

After successful setup, add `Environment=XUI_PACKAGE_ROUTING=1` in a systemd override for the panel service and restart that service. Until this explicit opt-in and setup are complete, automatic apply returns a setup message and manual export remains available. No helper or Nginx changes have been deployed to the live AWS server by this code change.

Managed files: `/etc/nginx/nexa-packages-auto.conf` (top-level stream include), `/etc/nginx/conf.d/nexa-packages-auto.conf` (inside HTTP), and `/var/lib/3x-ui/package-routing/routes.json` (private manifest). The helper uses an exclusive process lock, validated hostnames/ports, fixed localhost upstreams and fixed Nginx/systemctl argument arrays. Updates merge saved routes across users/inbounds; collisions fail before writing. Managed routes are retained on inbound deletion until reviewed cleanup; do not reuse a stale destination port without reconciling the manifest. Configs belonging to other tools are never edited by automatic apply. Backups are retained under the state directory. Both config-test and reload failures restore the previous files and attempt to reload them. If rollback reload itself fails the UI reports that instead of enabling clients.


## Main ports, named packages and clients

The Inbounds toolbar's **Package setup** button now opens **Main ports & packages**.

1. Add a main/public port (for example 443). This registers the port; it does not open AWS rules.
2. Enter a package name and SNI, then **Set up package**. Alternatively import the PDF presets for that main port.
3. Select your certificate template, confirm the public hostname and certificate verification hostname, review and save the plan. The TLS certificate must cover the verification hostname.
4. **Apply routing & enable automatically** configures the managed router using the installed helper and enables the saved physical inbounds only after routing succeeds.
5. Return to the manager and select **Manage clients** on the package. Add clients with a unique name, quota in GB and validity. Link/QR uses the package's public port. Full client management remains available for quota/expiry edits, disable/delete and larger lists.

PackagePort and PackageProfile records are persisted in the panel database and included in ordinary database backups. Same main port/SNI packages get separate package records, client groups and Host rules but reuse the deterministic physical inbound. Different SNIs use different localhost inbounds. Names do not participate in Nginx routing. Repeating a completed setup resumes the same package; it does not recreate clients. Setup failures retain explicit partial progress for retry.

Each new client is forced onto the package's physical inbound and dedicated Host rule on the server. Shared transport therefore does not mix package client lists or advertise other packages' names. IDs, quotas and expiries use the normal 3X-UI client service. The package manager shows the latest 500 clients per package; full client management provides the larger paginated view.

### AWS rule check and Retry

Install AWS CLI at `/usr/bin/aws` or `/usr/local/bin/aws` on the EC2 instance. Attach an EC2 instance role with these read-only permissions (no AWS keys in the browser or panel configuration):

```json
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["ec2:DescribeInstances","ec2:DescribeSecurityGroups"],"Resource":"*"}]}
```

**Check port / Retry** reads IMDSv2 instance identity and checks the primary network interface's security groups afresh. It reports the local listener separately from AWS permission. `allowed` means TCP is allowed for public IPv4 (`0.0.0.0/0`); `restricted` means only selected sources or IPv6 rules exist; `blocked` means no matching permission; `unknown` means the check could not run (for example IAM denied, CLI absent or non-EC2 host). Add the desired TCP inbound rule in the AWS console and Retry. The helper never edits AWS rules.

This is an AWS security-group permission check, not an external connectivity probe. NACLs, OS firewalls and network/provider behavior can still affect connectivity. Creating multiple internal inbounds does not require exposing their localhost ports. Linux/root helper setup and `XUI_PACKAGE_ROUTING=1` remain required once per server.
