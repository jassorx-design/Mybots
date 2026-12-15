#!/usr/bin/env python3
"""Helper messagerie Mybots (stdlib uniquement): IMAP (test/fetch) et SMTP (send).
Reçoit une requête JSON sur stdin, répond une ligne JSON sur stdout. Aucun mot de passe
dans les arguments (stdin), jamais journalisé.
Actions:
  {"action":"test",  "imap":{host,port,secure,user,password}}
  {"action":"fetch", "imap":{...}, "criteria":{folder,unread,fromContains,subjectContains,sinceDays,maxMessages}}
  {"action":"send",  "smtp":{host,port,secure,user,password,from}, "to","subject","body"}
"""
import email
import email.policy
import imaplib
import json
import smtplib
import sys
from datetime import date, timedelta
from email.message import EmailMessage


def out(obj):
    print(json.dumps(obj, ensure_ascii=False))
    sys.stdout.flush()


def imap_connect(cfg):
    host, port = cfg.get("host", ""), int(cfg.get("port") or 993)
    if not host:
        raise ValueError("Hôte IMAP manquant (Réglages › Messagerie)")
    if cfg.get("secure", True):
        conn = imaplib.IMAP4_SSL(host, port, timeout=20)
    else:
        conn = imaplib.IMAP4(host, port, timeout=20)
        try:
            conn.starttls()
        except Exception:
            pass
    if not cfg.get("user"):
        raise ValueError("Utilisateur IMAP vide : renseignez votre adresse dans Réglages › Messagerie")
    if not cfg.get("password"):
        raise ValueError("Mot de passe IMAP absent du serveur : ajoutez IMAP_PASSWORD=… dans ~/.config/mybots/server.env (mot de passe d'application Gmail), puis redémarrez Mybots")
    conn.login(cfg.get("user", ""), cfg.get("password", ""))
    return conn


def body_text(msg):
    if msg.is_multipart():
        for part in msg.walk():
            if part.get_content_type() == "text/plain" and part.get_content_disposition() != "attachment":
                try:
                    return part.get_payload(decode=True).decode(part.get_content_charset() or "utf-8", "replace")
                except Exception:
                    continue
        return ""
    try:
        payload = msg.get_payload(decode=True)
        return payload.decode(msg.get_content_charset() or "utf-8", "replace") if payload else ""
    except Exception:
        return ""


def do_test(cfg):
    conn = imap_connect(cfg)
    try:
        typ, data = conn.select(cfg.get("folder") or "INBOX", readonly=True)
        count = int(data[0]) if typ == "OK" and data and data[0] else 0
        return {"ok": True, "folder": cfg.get("folder") or "INBOX", "messages": count, "user": cfg.get("user", "")}
    finally:
        try:
            conn.logout()
        except Exception:
            pass


def do_fetch(cfg, crit):
    conn = imap_connect(cfg)
    folder = (crit or {}).get("folder") or "INBOX"
    try:
        conn.select(folder, readonly=True)
        parts = []
        if crit.get("unread"):
            parts.append("UNSEEN")
        if crit.get("fromContains"):
            parts.append('FROM "%s"' % str(crit["fromContains"]).replace('"', ""))
        if crit.get("subjectContains"):
            parts.append('SUBJECT "%s"' % str(crit["subjectContains"]).replace('"', ""))
        if crit.get("sinceDays"):
            since = date.today() - timedelta(days=int(crit["sinceDays"]))
            parts.append("SINCE %02d-%s-%d" % (since.day, since.strftime("%b"), since.year))
        query = " ".join(parts) if parts else "ALL"
        typ, data = conn.search(None, query)
        ids = (data[0].split() if typ == "OK" and data and data[0] else [])
        limit = max(1, min(int(crit.get("maxMessages") or 20), 100))
        ids = list(reversed(ids))[:limit]
        emails = []
        for mid in ids:
            typ, msgdata = conn.fetch(mid, "(BODY.PEEK[])")
            if typ != "OK" or not msgdata:
                continue
            raw = msgdata[0][1] if isinstance(msgdata[0], tuple) else b""
            msg = email.message_from_bytes(raw, policy=email.policy.default)
            text = " ".join(body_text(msg).split())[:1800]
            emails.append({
                "uid": mid.decode("ascii", "replace"),
                "date": str(msg.get("Date", "")),
                "from": str(msg.get("From", "")),
                "to": str(msg.get("To", "")),
                "subject": str(msg.get("Subject", "")) or "(sans objet)",
                "excerpt": text,
            })
        return {"ok": True, "folder": folder, "count": len(emails), "emails": emails}
    finally:
        try:
            conn.logout()
        except Exception:
            pass


def do_send(cfg, payload):
    host, port = cfg.get("host", ""), int(cfg.get("port") or 587)
    if not host:
        raise ValueError("Hôte SMTP manquant (Réglages › Messagerie)")
    msg = EmailMessage()
    msg["From"] = cfg.get("from") or cfg.get("user", "")
    msg["To"] = payload.get("to", "")
    msg["Subject"] = payload.get("subject", "Mybots")
    msg.set_content(payload.get("body", ""))
    if cfg.get("secure"):
        client = smtplib.SMTP_SSL(host, port, timeout=20)
    else:
        client = smtplib.SMTP(host, port, timeout=20)
        try:
            client.starttls()
        except Exception:
            pass
    try:
        if cfg.get("user") and not cfg.get("password"):
            raise ValueError("Mot de passe SMTP absent du serveur : ajoutez SMTP_PASSWORD=… dans ~/.config/mybots/server.env, puis redémarrez Mybots")
        if cfg.get("user"):
            client.login(cfg["user"], cfg.get("password", ""))
        client.send_message(msg)
    finally:
        try:
            client.quit()
        except Exception:
            pass
    return {"ok": True, "to": payload.get("to", "")}


def main():
    try:
        req = json.loads(sys.stdin.read() or "{}")
        action = req.get("action")
        if action == "test":
            out(do_test(req.get("imap") or {}))
        elif action == "fetch":
            out(do_fetch(req.get("imap") or {}, req.get("criteria") or {}))
        elif action == "send":
            out(do_send(req.get("smtp") or {}, req))
        else:
            out({"ok": False, "error": f"Action inconnue: {action}"})
    except Exception as e:  # ne jamais faire fuiter la config/mot de passe
        out({"ok": False, "error": str(e)[:500]})


if __name__ == "__main__":
    main()
