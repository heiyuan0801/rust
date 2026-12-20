"""A staged switch is tested using disposable programs and a loopback port."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time

def run(fault):
    with tempfile.TemporaryDirectory(prefix="wg-update-") as tmp:
        home=Path(tmp)
        program=home/'gateway'
        shutil.copy2(sys.argv[1],program)
        original=program.read_bytes()
        marker=json.loads(subprocess.check_output([program,'--update-info']))
        current=marker['version']
        marker['version']='0.0.9'
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0))
            port=sock.getsockname()[1]
        env=dict(os.environ,WG_HOME=tmp,WG_PORT=str(port))
        def api(path,data=None,auth=True):
            conn=http.client.HTTPConnection('127.0.0.1',port,timeout=3)
            headers={'content-type':'application/json'}
            if auth: headers['Authorization']='Bearer '+(home/'admin.token').read_text().strip()
            conn.request('POST' if data is not None else 'GET',path,json.dumps(data) if data is not None else None,headers)
            response=conn.getresponse()
            payload=json.loads(response.read())
            conn.close()
            return response.status,payload
        process=subprocess.Popen([program],env=env,stdout=subprocess.DEVNULL)
        try:
            for _ in range(100):
                try:
                    if api('/health',auth=False)[1]['version']==current: break
                except OSError: pass
                time.sleep(.1)
            assert api('/admin/updates',auth=False)[0]==401
            assert api('/admin/updates/check',{})[0]==400
            assert api('/admin/groups',{'name':'keep-me'})[0] in [200,201]
            keys=[(home/f).read_bytes() for f in ('admin.token','master.key')]
            stage=home/'updates'
            stage.mkdir(exist_ok=True)
            fixture='''#!/usr/bin/env python3
import sys, os, json
from http.server import BaseHTTPRequestHandler, HTTPServer
if '--update-info' in sys.argv:
    print(%r)
    sys.exit(0)
if %r: sys.exit(7)
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"service":"wangguan-rs","version":"0.0.9"}')
    def log_message(self,*args): pass
HTTPServer(('127.0.0.1',int(os.environ['WG_PORT'])), H).serve_forever()
'''%(json.dumps(marker),fault)
            artifact=fixture.encode()
            (stage/'previous.bin').write_bytes(artifact)
            metadata=dict(marker,file='wangguan-rs-0.0.9-'+marker['platform'],bytes=len(artifact),
                          notes='',sha256=hashlib.sha256(artifact).hexdigest())
            (stage/'previous.json').write_text(json.dumps(metadata))
            change={'version':'0.0.9','sha256':'','confirm':True}
            assert api('/admin/updates/rollback',dict(change,confirm=False))[0]==400
            result=api('/admin/updates/rollback',change)
            assert result[0]==200 and result[1]['switching'],result
            assert process.wait(timeout=24)==0
            assert api('/health',auth=False)[1]['version']==(current if fault else '0.0.9')
            assert (stage/'result').read_text()==('reverted' if fault else 'installed')
            assert program.read_bytes()==(original if fault else artifact)
            assert (stage/'previous.bin').read_bytes()==original
            backup=next((home/'backups').glob('update-*/gateway.db'))
            with sqlite3.connect(backup) as db:
                assert db.execute('pragma integrity_check').fetchone()==('ok',)
                assert db.execute('select name from groups').fetchall()==[('keep-me',)]
            assert keys==[(home/f).read_bytes() for f in ('admin.token','master.key')]
            if fault: assert api('/admin/groups')[1]['data'][0]['name']=='keep-me'
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=6)
            pid=home/'gateway.pid'
            if pid.is_file():
                try: os.kill(int(pid.read_text()), signal.SIGTERM)
                except ProcessLookupError: pass
                for _ in range(50):
                    with socket.socket() as conn:
                        if conn.connect_ex(('127.0.0.1',port))!=0: break
                    time.sleep(.05)

if __name__=='__main__':
    run(False)
    run(True)
    print("PASS staged switch, snapshot and health failure fallback on a private executable copy")
