# SSL Monitor -- Installation and Operations Guide

This guide explains how to install, configure, test, and run the Node.js
SSL certificate monitor on Ubuntu. It covers both a local test laptop
and a separate production Ubuntu server.

**No fixed installation directory is required.** Extract the project
wherever you choose. Do not hardcode `/opt/ssl-monitor` or a
laptop-specific path in the application.

## 1. What the application does

The monitor is designed to:

-   Discover Certbot-managed SSL certificates.
-   Inspect certificate expiry, fingerprint, and domains using OpenSSL.
-   Check certificates twice daily, by default at 06:00 and 18:00.
-   Attempt renewal when a certificate has 14 days or fewer remaining.
-   Classify certificate status and send configured email notifications.
-   Write daily logs and state information to separate Linux
    directories.

The application monitors Certbot-managed certificates only. It does not
automatically discover every manually installed certificate or
certificates inside Docker containers.

### Monitoring schedule

The default `.env` settings are:

``` env
TIMEZONE=Asia/Yangon
CHECK_TIMES=06:00,18:00
RENEW_THRESHOLD_DAYS=14
```

The supplied timer design triggers the systemd service every minute. The
Node.js application reads `TIMEZONE` and `CHECK_TIMES`, performs a
certificate scan only at the configured times, and uses state to avoid
repeating a check in the same scheduled slot.

The timer is therefore a trigger mechanism; the twice-daily schedule is
enforced by the application.

## 2. Project structure

``` text
ssl-monitor-node/
├── app/
│   └── index.js
├── systemd/
│   ├── ssl-monitor.service
│   └── ssl-monitor.timer
├── .env.example
├── .env
├── package.json
└── README.md
```

Example project locations could be `/home/ubuntu/apps/ssl-monitor/` on a
server or your existing extracted directory on your laptop. There is no
requirement to use `/opt`.

### `.env` path handling

In `app/index.js`, use a project-relative default:

``` js
const path = require('path');

const envFile = process.env.ENV_FILE ||
  path.join(__dirname, '..', '.env');
```

Since `index.js` is inside `app/`, this resolves to `.env` in the
project root, wherever the project is located.

`ENV_FILE` is an optional operating-system environment variable that
tells the application where its `.env` file is. **Do not add `ENV_FILE`
inside `.env`.** If systemd supplies an explicit path, it overrides the
project-relative fallback.

## 3. Requirements

Install or verify these on Ubuntu:

-   Node.js.
-   Certbot.
-   OpenSSL.
-   Postfix or another sendmail-compatible local mail transport.
-   systemd.

Check versions and executable paths:

``` bash
node --version
npm --version
command -v node
certbot --version
command -v certbot
openssl version
command -v sendmail
```

The application is intended to use Node.js built-in modules and system
commands rather than additional npm packages. Review `package.json`
before installing dependencies; do not install packages unnecessarily.

## 4. Extract the project

If the ZIP is in `~/Downloads`:

``` bash
cd ~/Downloads
unzip ssl-monitor-nodejs.zip
cd ssl-monitor-node
ls -la
```

`ls -la` is important because `.env.example` is a hidden file.

If the project is already extracted, do not extract it again.

## 5. Configure `.env`

From the project root:

``` bash
cp .env.example .env
nano .env
```

Example:

``` env
APP_NAME=ssl-monitor
TIMEZONE=Asia/Yangon

CHECK_TIMES=06:00,18:00
RENEW_THRESHOLD_DAYS=14

CERTBOT_PATH=/usr/bin/certbot
CERTBOT_RENEWAL_DIR=/etc/letsencrypt/renewal
CERTBOT_LIVE_DIR=/etc/letsencrypt/live

MAIL_FROM=monitor@example.com
MAIL_TO=admin@example.com
MAIL_CC=
MAIL_COMMAND=/usr/sbin/sendmail

ALERT_PRIORITIES=2,3,4

LOG_DIR=/var/log/ssl-monitor
STATE_DIR=/var/lib/ssl-monitor
LOCK_FILE=/run/ssl-monitor/monitor.lock

LOG_LEVEL=INFO
```

Replace the example email addresses with the intended addresses for your
environment. Save in nano with `Ctrl+O`, `Enter`, then `Ctrl+X`.

Protect the file:

``` bash
chmod 600 .env
```

### Configuration reference

  -----------------------------------------------------------------------
  Setting                             Purpose
  ----------------------------------- -----------------------------------
  `APP_NAME`                          Application name.

  `TIMEZONE`                          Timezone used for scheduled-time
                                      checks.

  `CHECK_TIMES`                       Daily check times in 24-hour
                                      `HH:MM` format, comma-separated.

  `RENEW_THRESHOLD_DAYS`              Renewal threshold in days.

  `CERTBOT_PATH`                      Absolute path to Certbot.

  `CERTBOT_RENEWAL_DIR`               Certbot renewal configuration
                                      directory.

  `CERTBOT_LIVE_DIR`                  Certbot live certificate directory.

  `MAIL_FROM`                         Notification sender address.

  `MAIL_TO`                           Main notification recipient.

  `MAIL_CC`                           Optional CC recipient(s).

  `MAIL_COMMAND`                      Sendmail-compatible command.

  `ALERT_PRIORITIES`                  Routine priorities that generate
                                      notifications.

  `LOG_DIR`                           Daily application log directory.

  `STATE_DIR`                         State used to avoid duplicate
                                      scheduled runs.

  `LOCK_FILE`                         Lock file used to prevent
                                      concurrent runs.

  `LOG_LEVEL`                         Configured logging level.
  -----------------------------------------------------------------------

### Priority rules

  Priority   Meaning   Remaining validity
  ---------- --------- -----------------------------------------------------
  P1         Healthy   More than 14 days
  P2         Warning   More than 3 days and up to 14 days
  P3         High      More than 0 days and up to 3 days
  P4         Expired   0 days or fewer
  P5         Error     Discovery, inspection, renewal, or monitoring error

P1 is normally not emailed. P2--P4 are controlled by `ALERT_PRIORITIES`.
P5 always bypasses the filter and is emailed.

Use:

``` env
ALERT_PRIORITIES=2,3,4
```

Do not include priority 5 in this list; the application validates that
only routine priorities 1--4 may be configured.

The priority boundaries above describe the default 14-day policy. If you
change `RENEW_THRESHOLD_DAYS`, review the priority classification logic
as well so the policy remains consistent.

## 6. Install and verify Certbot and OpenSSL

One Ubuntu installation option for Certbot is:

``` bash
sudo snap install --classic certbot
```

Verify:

``` bash
certbot --version
sudo certbot certificates
```

The usual Certbot directories are:

``` text
/etc/letsencrypt/renewal/
/etc/letsencrypt/live/
```

If `certbot certificates` reports no certificates, there are currently
no Certbot-managed certificates on that machine. This is normal on a
laptop used only for testing the application. It does not test real
certificate renewal.

Verify OpenSSL:

``` bash
openssl version
```

## 7. Configure Postfix email delivery

The application submits mail through the local sendmail interface.
Postfix can relay it through an SMTP provider.

Install:

``` bash
sudo apt update
sudo apt install postfix mailutils libsasl2-modules -y
```

For Gmail SMTP relay, configure:

``` bash
sudo postconf -e 'relayhost = [smtp.gmail.com]:587'
sudo postconf -e 'smtp_tls_security_level = encrypt'
sudo postconf -e 'smtp_tls_CApath = /etc/ssl/certs'
sudo postconf -e 'smtp_sasl_auth_enable = yes'
sudo postconf -e 'smtp_sasl_password_maps = hash:/etc/postfix/sasl_passwd'
sudo postconf -e 'smtp_sasl_security_options = noanonymous'
```

Create the SMTP credential file:

``` bash
sudo nano /etc/postfix/sasl_passwd
```

Add the SMTP account and an app-specific password:

``` text
[smtp.gmail.com]:587 your-account@gmail.com:YOUR_APP_PASSWORD
```

Do not use your normal Gmail password. Protect the credentials and
create the lookup database:

``` bash
sudo chmod 600 /etc/postfix/sasl_passwd
sudo postmap /etc/postfix/sasl_passwd
sudo chmod 600 /etc/postfix/sasl_passwd.db
```

Restart and check Postfix:

``` bash
sudo systemctl restart postfix
sudo postfix status
```

Test email:

``` bash
echo "SSL Monitor SMTP test" | mail -s "SSL Monitor Test" recipient@example.com
```

Check delivery logs:

``` bash
sudo tail -n 50 /var/log/mail.log
```

A `status=sent (250 2.0.0 OK ...)` entry means the remote SMTP server
accepted the message. It does not guarantee inbox placement; check spam
or provider delivery logs if needed.

Keep Postfix credentials outside the project and never commit them to
source control.

## 8. Create log, state, and lock directories

The example configuration uses:

``` bash
sudo mkdir -p /var/log/ssl-monitor
sudo mkdir -p /var/lib/ssl-monitor
sudo mkdir -p /run/ssl-monitor
```

  -----------------------------------------------------------------------
  Directory                           Purpose
  ----------------------------------- -----------------------------------
  `/var/log/ssl-monitor`              Daily application logs.

  `/var/lib/ssl-monitor`              State for scheduled-run duplicate
                                      prevention.

  `/run/ssl-monitor`                  Runtime lock file.
  -----------------------------------------------------------------------

Ensure the account used by the systemd service can access these
directories and the Certbot files. Do not make them world-writable.
Since `/run` is temporary and cleared on reboot, ensure the lock
directory is recreated at service startup; systemd
`RuntimeDirectory=ssl-monitor` may be suitable if it matches the
service's configuration.

## 9. Run the application manually

First move to the project root:

``` bash
cd /path/to/ssl-monitor-node
```

Check JavaScript syntax:

``` bash
node --check app/index.js
```

Run a manual monitoring pass:

``` bash
node app/index.js --now
```

If elevated permissions are required to inspect Certbot files or perform
renewal, use the actual Node.js executable path and an explicit `.env`
path:

``` bash
sudo ENV_FILE="/absolute/path/to/ssl-monitor-node/.env" \
/absolute/path/to/node \
"/absolute/path/to/ssl-monitor-node/app/index.js" --now
```

Find the Node.js executable with:

``` bash
command -v node
```

With NVM, `sudo node` may fail because sudo does not inherit the NVM
PATH. Use the absolute Node.js executable path.

Inspect today's application log:

``` bash
sudo tail -n 100 /var/log/ssl-monitor/$(date +%F).log
```

Follow the log:

``` bash
sudo tail -f /var/log/ssl-monitor/$(date +%F).log
```

Inspect mail delivery:

``` bash
sudo tail -n 50 /var/log/mail.log
```

If the machine has no Certbot-managed certificates, confirm from the
application logs how the empty certificate inventory is handled. An
empty inventory does not prove renewal works.

## 10. Configure systemd automation

The project contains:

``` text
systemd/
├── ssl-monitor.service
└── ssl-monitor.timer
```

Before installing the units, edit `systemd/ssl-monitor.service` so it
uses the actual project location and actual Node.js executable on the
target server.

Find Node.js:

``` bash
command -v node
```

The service needs equivalent settings to these, adapted to your
deployment:

``` ini
[Service]
Type=oneshot
WorkingDirectory=/absolute/path/to/ssl-monitor-node
Environment=ENV_FILE=/absolute/path/to/ssl-monitor-node/.env
ExecStart=/absolute/path/to/node /absolute/path/to/ssl-monitor-node/app/index.js
```

Retain and review any other settings already present in the supplied
service file. Do not blindly replace the whole file without checking its
existing configuration.

The supplied timer design is intended to trigger the service every
minute:

``` ini
[Unit]
Description=Run SSL Monitor periodically

[Timer]
OnCalendar=*-*-* *:*:00
Persistent=true
Unit=ssl-monitor.service

[Install]
WantedBy=timers.target
```

The application then performs checks only at the configured
`CHECK_TIMES`. Review the actual timer file before installation to
confirm its schedule.

After editing both unit files, install them from the project root:

``` bash
sudo cp systemd/ssl-monitor.service /etc/systemd/system/
sudo cp systemd/ssl-monitor.timer /etc/systemd/system/

sudo systemctl daemon-reload
sudo systemctl enable --now ssl-monitor.timer
```

Verify:

``` bash
systemctl status ssl-monitor.timer
systemctl list-timers --all | grep ssl-monitor
```

Inspect service execution:

``` bash
sudo journalctl -u ssl-monitor.service -n 100
sudo journalctl -u ssl-monitor.service -f
```

Disable automatic checks if needed:

``` bash
sudo systemctl disable --now ssl-monitor.timer
```

### Important: `ENV_FILE` and systemd

`ENV_FILE` belongs in the systemd service's process environment when you
want to specify an explicit configuration path:

``` ini
Environment=ENV_FILE=/absolute/path/to/ssl-monitor-node/.env
```

It does **not** belong inside the application's `.env` file. The
project-relative fallback means you can omit this systemd variable if
the application is run from the expected project structure and its
working files are accessible.

## 11. Renewal and web-server reload

When a certificate reaches the configured renewal threshold, the
application attempts renewal through Certbot for that certificate.

After renewal, the application is intended to inspect the resulting
certificate and verify that its expiry has extended. A success
notification should include the old and new expiry dates and use the
certificate's pre-renewal priority.

Renewing a certificate does not automatically guarantee that every web
server or application using it reloads the new certificate. Verify that
the relevant Certbot installer or deploy hook reloads the consuming
service, such as NGINX or Apache. Do not assume this is configured by
the monitor itself.

## 12. Troubleshooting

### `sudo: node: command not found`

Run:

``` bash
command -v node
```

Use the absolute executable path in manual commands and systemd
`ExecStart`.

### `ALERT_PRIORITIES may contain routine priorities 1,2,3,4 only`

Edit `.env` and set:

``` env
ALERT_PRIORITIES=2,3,4
```

Priority 5 is always sent for errors and must not be included in the
routine filter.

### Certbot reports no certificates

Run:

``` bash
sudo certbot certificates
sudo ls -la /etc/letsencrypt/renewal/
sudo ls -la /etc/letsencrypt/live/
```

An empty inventory means there are no Certbot-managed certificates
available for this monitor to inspect.

### Email is not delivered

Check:

``` bash
sudo postfix status
sudo tail -n 100 /var/log/mail.log
```

Review relay host, SASL credentials, TLS configuration, and SMTP
provider requirements.

### Timer is not running

Check:

``` bash
systemctl status ssl-monitor.timer
systemctl list-timers --all | grep ssl-monitor
sudo journalctl -u ssl-monitor.service -n 100
```

After editing a systemd unit:

``` bash
sudo systemctl daemon-reload
sudo systemctl restart ssl-monitor.timer
```

### Checks do not occur at the expected time

Verify `TIMEZONE`, `CHECK_TIMES`, the server clock, timer status,
service access to `.env`, and the application's scheduled-run state.

## 13. Production-readiness checklist

Do not rely on the monitor for production certificates until these
behaviors have been tested on the target server in a controlled way:

-   [ ] The application loads `.env` from the project root or explicit
    `ENV_FILE`.
-   [ ] systemd uses the correct project directory and Node.js
    executable.
-   [ ] The server clock and configured timezone are correct.
-   [ ] The application performs one check at 06:00 and one at 18:00.
-   [ ] Repeated timer triggers do not duplicate a scheduled check.
-   [ ] Certbot certificate discovery works.
-   [ ] Expiry calculations and P1--P4 classifications are correct.
-   [ ] Routine notification filtering works.
-   [ ] P5 errors always generate notifications.
-   [ ] Renewal success is verified against the new certificate.
-   [ ] Renewal failure generates an error notification.
-   [ ] The consuming web server or application reloads after renewal.
-   [ ] Logs and state are written correctly.
-   [ ] Lock handling recovers safely after an interrupted run.
-   [ ] Email delivery is verified beyond local Postfix submission.

The project has not been fully integration-tested merely by passing a
JavaScript syntax check or sending a test email.

## 14. Useful command reference

  ---------------------------------------------------------------------------------------------
  Task                                Command
  ----------------------------------- ---------------------------------------------------------
  Node.js version                     `node --version`

  JavaScript syntax                   `node --check app/index.js`

  Certbot certificates                `sudo certbot certificates`

  OpenSSL version                     `openssl version`

  Postfix status                      `sudo postfix status`

  Today's application log             `sudo tail -n 100 /var/log/ssl-monitor/$(date +%F).log`

  Follow application log              `sudo tail -f /var/log/ssl-monitor/$(date +%F).log`

  Mail log                            `sudo tail -n 100 /var/log/mail.log`

  Timer status                        `systemctl status ssl-monitor.timer`

  Timer schedule                      `systemctl list-timers --all`

  Service journal                     `sudo journalctl -u ssl-monitor.service -n 100`

  Follow service journal              `sudo journalctl -u ssl-monitor.service -f`

  Disable timer                       `sudo systemctl disable --now ssl-monitor.timer`
  ---------------------------------------------------------------------------------------------

## 15. Deployment reminders

-   Extract the project wherever appropriate; no `/opt` directory is
    required.
-   Do not hardcode local laptop paths in application source.
-   Prefer the `path.join(__dirname, '..', '.env')` fallback.
-   Use systemd `Environment=ENV_FILE=...` only when an explicit config
    path is needed.
-   Do not put `ENV_FILE` inside `.env`.
-   Keep `.env` and SMTP credentials private.
-   The monitor is for Certbot-managed certificates.
-   The timer triggers the service; the application enforces the
    twice-daily schedule.
-   Test renewal, notification, and web-server reload behavior before
    production use.
