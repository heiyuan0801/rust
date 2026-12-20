"""Validate native PostgreSQL-only paths with private homes and loopback stations."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import os
import sys
import tempfile
from smoke import CHAT, gateway, upstream


def exercise(binary, database):
    with tempfile.TemporaryDirectory(prefix='wg-pg-test-') as d, upstream('mock', []) as provider:
        home = Path(d)
        with gateway(binary, home, {provider.key}) as api:
            assert api.request('GET', '/health')['database'] == database
            assert (home / 'gateway.db').exists() == (database == 'sqlite')
            def admin(path, body=None, method=None):
                return api.request(method or ('GET' if body is None else 'POST'),
                                   '/admin/'+path, api.admin, body)
            if database=='postgres':
                import subprocess
                with tempfile.TemporaryDirectory(prefix='wg-pg-lock-') as alt:
                    import shutil as copy_files
                    for f in ('master.key','admin.token'):
                        copy_files.copy2(home/f,Path(alt)/f)
                    config=dict(os.environ,WG_HOME=alt,WG_PORT='0',
                                WG_DATABASE_URL=os.environ['WG_TEST_POSTGRES_URL'],
                                WG_PG_SCHEMA=os.environ['WG_TEST_PG_SCHEMA'])
                    other=subprocess.run([binary],env=config,capture_output=True,timeout=8)
                    assert other.returncode!=0 and b'Another gateway' in other.stderr
            gid = admin('groups', {'name': 'Main'})['id']
            secret = admin('keys', {'name': 'request key', 'group_id': gid})
            uid = admin('upstreams', {'name': 'station', 'api_keys': [provider.key],
                        'group_ids': [gid], 'base_url': provider.url, 'models': ['shared']})['id']
            admin('prices', {'model':'shared', 'per_request':0.5}, 'PUT')
            admin('procurement', {'upstream_id': uid, 'model': 'shared',
                                  'workload':'text', 'per_request':0.1}, 'PUT')
            admin('image-policies', {'group_id':gid, 'policy':{'enabled':True,
                                        'upstream_ids':[uid]}}, 'PUT')
            admin('keys/'+str(secret['id'])+'/policy', {'max_requests': 3}, 'PUT')
            def send(_):
                with api.response('POST', CHAT, secret['key'], {'model':'shared',
                    'messages':[{'role':'user','content':'hello'}]},expected=(200,429)) as r:
                    r.read()
                    return r.status
            with ThreadPoolExecutor(max_workers=6) as tasks:
                status = list(tasks.map(send, range(12)))
            assert status.count(200) == 3 and status.count(429) == 9
            for dimension in ('day','hour','group','key','model','upstream'):
                usage = admin('usage?by='+dimension)['total']
                assert usage['requests'] == 3 and usage['cost'] == 0.3 and usage['revenue'] == 1.5
            admin('ops/channels',{'kind':'telegram', 'label':'offline',
                 'enabled':False,'balance_only':True,'confirm':True,
                 'settings':{'bot_token':'123456:mock-private-channel','chat_id':'123'}})
            admin('workspaces', {'name':'workspace','group_ids':[gid]})
            for route in ('ops/summary','ops/events','ops/accounts','ops/channels','ops/oauth/status',
                          'ops/checkins','ops/notices','archives/policy','performance','insights',
                          'dispatch/logs','requests','marketplace','usage/requests?pending=true'):
                admin(route)
            assert api.request('GET','/health/groups')['groups'][0]['name']=='Main'
            assert not admin('ops/channels')['data'][0]['enabled']
            archive=admin('ops/backup/export',{'confirm':True})
            print('PASS native driver, 12-way burst capped at 3 calls, ledger and analytics, protected configuration')
        if database=='postgres':
            with tempfile.TemporaryDirectory(prefix='wg-pg-wrong-master-') as alt:
                import subprocess
                (Path(alt)/'master.key').write_bytes(os.urandom(32))
                (Path(alt)/'master.key').chmod(0o600)
                (Path(alt)/'admin.token').write_bytes((home/'admin.token').read_bytes())
                (Path(alt)/'admin.token').chmod(0o600)
                other=subprocess.run([binary],env=dict(config,WG_HOME=alt),capture_output=True,timeout=8)
                assert other.returncode!=0 and b'Mismatched master.key' in other.stderr
            print("PASS schema lease and master-key binding")
        return archive, (home/'master.key').read_bytes()


def restore(binary, archive, master, database):
    with tempfile.TemporaryDirectory(prefix='wg-pg-restore-') as d:
        home=Path(d)
        (home/'master.key').write_bytes(master)
        (home/'master.key').chmod(0o600)
        with gateway(binary,home,set()) as api:
            assert api.request('GET','/health')['database']==database
            def admin(path, body=None):
                return api.request('GET' if body is None else 'POST','/admin/'+path,api.admin,body)
            admin('ops/backup/import',dict(archive,confirm=True))
            assert not admin('keys')['data'][0]['enabled']
            assert not admin('upstreams')['data'][0]['enabled']
            assert admin('ops/channels')['data'][0]['balance_only']
            assert admin('procurement')['data'][0]['per_request']==0.1
            assert admin('image-policies')['data'][0]['policy']['upstream_ids']
            assert admin('groups',{'name':'new'})['id']>1
            assert admin('keys',{'name':'new','group_id':1})['id']>1
        print('PASS encrypted restore into',database,'with preserved IDs and disabled credentials')



def offline_transfer(sqlite, program, schema, pg):
    import subprocess
    import hashlib
    import json
    import time
    with tempfile.TemporaryDirectory(prefix='wg-copy-') as tmp,upstream('local',[]) as site:
        home = Path(tmp)
        os.environ.pop('WG_TEST_POSTGRES_URL',None)
        with gateway(sqlite,home,{site.key}) as api:
            def admin(path,body=None,method=None):
                return api.request(method or ('GET' if body is None else 'POST'), '/admin/'+path,api.admin,body)
            gid = admin('groups',{'name':'keep'})['id']
            gone = admin('groups',{'name':'deleted'})['id']
            admin('groups/'+str(gone), None, 'DELETE')
            key = admin('keys',{'name':'keep','group_id':gid})['key']
            uid = admin('upstreams',{'name':'source','api_key':site.key,'models':['shared'],
                        'group_ids':[gid],'base_url':site.url})['id']
            admin('prices',{'model':'shared','per_request':0.5},'PUT')
            admin('procurement',{'model':'shared','upstream_id':uid,'workload':'text',
                                 'per_request':0.125},'PUT')
            for _ in range(2):
                api.request('POST',CHAT,key,{'model':'shared','messages':[]})
            time.sleep(1.1)
            before=int(time.time())
            preview=admin('archives/preview',{'before':before})
            assert preview['rows']==2
            info=admin('archives',{'before':before,'confirm':True,'sha256':preview['sha256']})
        os.environ['WG_TEST_POSTGRES_URL']=pg
        os.environ['WG_TEST_PG_SCHEMA']=schema+'_migrate'
        os.environ['WG_TEST_PG_SCHEMA']=schema+'_copy'
        cfg=dict(os.environ,WG_HOME=tmp,WG_DATABASE_URL=pg,WG_PG_SCHEMA=schema+'_copy',WG_PORT='0')
        old=hashlib.sha256((home/'gateway.db').read_bytes()).hexdigest()
        def transfer():
            return subprocess.run([program,'--import-sqlite'],env=cfg,timeout=12,capture_output=True)
        copied=transfer()
        assert copied.returncode==0, "migration failed"
        assert transfer().returncode!=0, "the migration must refuse a nonempty destination"
        assert hashlib.sha256((home/'gateway.db').read_bytes()).hexdigest()==old
        with gateway(program,home,{site.key}) as api:
            assert admin('usage')['total']['requests']==2
            assert admin('usage')['total']['cost']==0.25
            assert admin('key-policies')['data'][0]['used_requests']==2
            assert admin('groups',{'name':'new'})['id']>gone
            assert len(admin('requests')['data'])==2
            with api.response('GET',f"/admin/archives/{info['id']}/download",api.admin) as response:
                assert hashlib.sha256(response.read()).hexdigest()==preview['sha256']
            api.request('POST',CHAT,key,{'model':'shared','messages':[]})
            assert admin('usage')['total']['requests']==3
            assert admin('key-policies')['data'][0]['used_requests']==3
        print("PASS offline v5 copy, source unchanged, counters and archive history retained, no identity reuse")


if __name__=='__main__':
    program=Path(sys.argv[1]).resolve()
    schema=os.environ["WG_TEST_PG_SCHEMA"]
    archive,master=exercise(program,'postgres')
    os.environ["WG_TEST_PG_SCHEMA"]=schema+"_restore"
    restore(program,archive,master,'postgres')
    if os.environ.get('WG_TEST_SQLITE_BIN'):
        sqlite=Path(os.environ['WG_TEST_SQLITE_BIN']).resolve()
        pg=os.environ.pop('WG_TEST_POSTGRES_URL')
        restore(sqlite,archive,master,'sqlite')
        archive,master=exercise(sqlite,'sqlite')
        os.environ['WG_TEST_POSTGRES_URL']=pg
        os.environ['WG_TEST_PG_SCHEMA']=schema+'_migrate'
        restore(program,archive,master,'postgres')

        offline_transfer(sqlite,program,schema,pg)
