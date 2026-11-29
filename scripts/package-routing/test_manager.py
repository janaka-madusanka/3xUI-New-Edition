import importlib.util
from pathlib import Path
import tempfile
import unittest
spec=importlib.util.spec_from_file_location('manager',Path(__file__).with_name('manager.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
def route(id=1,name='zoom.us',port=443,internal=10443): return dict(inboundId=id,publicPort=port,internalPort=internal,transport='tcp',names=[name])
class Tests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        root=Path(self.temp.name);self.calls=[]
        def run(args): self.calls.append(args);return ''
        self.manager=m.Manager(root/'nginx',root/'state',run)
        self.manager.main.parent.mkdir(parents=True)
        self.manager.main.write_text('http { include /etc/nginx/conf.d/*.conf; }\ninclude /etc/nginx/nexa-packages-auto.conf;')
        self.manager._write(self.manager.stream,m.MARKER+'stream {}\n')
        self.manager._write(self.manager.http,m.MARKER)
    def test_merge_and_idempotent(self):
        self.manager.apply({'owner':1,'routes':[route()]})
        self.manager.apply({'owner':2,'routes':[route(2,'netflix.com',internal=10444)]})
        self.manager.apply({'owner':1,'routes':[route()]})
        data=self.manager.stream.read_text();self.assertIn('zoom.us',data);self.assertIn('netflix.com',data)
        self.assertEqual(data.count('"443:zoom.us"'),1)
    def test_injection_conflict_and_other_owner_preserved(self):
        self.manager.apply({'owner':1,'routes':[route()]});before=self.manager.stream.read_bytes()
        for bad in [route(name='bad; include /tmp/evil'),route(port=22),route(3,internal=443)]:
            with self.assertRaises(m.RoutingError):self.manager.apply({'owner':2,'routes':[bad]})
        with self.assertRaises(m.RoutingError):self.manager.apply({'owner':2,'routes':[route(2,internal=10445)]})
        self.assertEqual(self.manager.stream.read_bytes(),before)
    def test_validation_and_reload_failures_restore_all_files(self):
        self.manager.apply({'owner':1,'routes':[route()]})
        before={p:p.read_bytes() for p in [self.manager.stream,self.manager.http,self.manager.manifest]}
        for fail_command in [['/usr/sbin/nginx','-t'],['/usr/bin/systemctl','reload','nginx']]:
            failed=[False]
            def run(args):
                if args==fail_command and not failed[0]:failed[0]=True;raise m.RoutingError('failure')
                return ''
            self.manager.run=run
            with self.assertRaises(m.RoutingError):self.manager.apply({'owner':1,'routes':[route(2,'netflix.com',internal=10444)]})
            self.assertEqual(before,{p:p.read_bytes() for p in before})
    def test_unmanaged_setup_is_never_overwritten(self):
        self.manager.stream.write_text('stream { # manual\n }')
        with self.assertRaises(m.RoutingError):self.manager.apply({'owner':1,'routes':[route()]})
        self.assertIn('manual',self.manager.stream.read_text())
    def test_listener_conflicts_are_rejected_before_writing(self):
        before=self.manager.stream.read_bytes()
        for output,command in [('LISTEN 0 4096 0.0.0.0:443 0.0.0.0:* users:(("xray",pid=1,fd=2))','ss'),('# configuration file /etc/nginx/conf.d/site.conf:\n listen 443 ssl;','nginx')]:
            self.manager.run=lambda args: output if args[0].endswith(command) else ''
            with self.assertRaises(m.RoutingError):self.manager.apply({'owner':1,'routes':[route()]})
            self.assertEqual(before,self.manager.stream.read_bytes())
    def test_fresh_bootstrap_and_missing_init_guard(self):
        self.manager.stream.unlink(); self.manager.http.unlink()
        with self.assertRaises(m.RoutingError): self.manager.apply({'owner':1,'routes':[route()]})
        self.manager.main.write_text('http { include /etc/nginx/conf.d/*.conf; }')
        self.assertTrue(self.manager.bootstrap()['configured'])
        self.assertTrue(self.manager.configured())
        self.manager.apply({'owner':1,'routes':[route()]})
    def test_bootstrap_refuses_existing_stream(self):
        self.manager.run=lambda args:'stream { manual configuration }'
        self.manager.stream.unlink();self.manager.http.unlink()
        with self.assertRaises(m.RoutingError):self.manager.bootstrap()
        self.assertFalse(self.manager.stream.exists())
class SecurityGroupTests(unittest.TestCase):
    def test_aggregate_rules_and_retry(self):
        denied=[{'IpPermissions':[{'IpProtocol':'tcp','FromPort':443,'ToPort':443,'IpRanges':[{'CidrIp':'0.0.0.0/0'}]}]}]
        self.assertEqual(m.security_group_state(denied,8443),'blocked')
        allowed=denied+[{'IpPermissions':[{'IpProtocol':'tcp','FromPort':8443,'ToPort':8443,'IpRanges':[{'CidrIp':'0.0.0.0/0'}]}]}]
        self.assertEqual(m.security_group_state(allowed,8443),'allowed')
    def test_restricted_ipv6_and_all_protocol(self):
        self.assertEqual(m.security_group_state([{'IpPermissions':[{'IpProtocol':'-1','IpRanges':[{'CidrIp':'10.0.0.0/8'}]}]}],443),'restricted')
        self.assertEqual(m.security_group_state([{'IpPermissions':[{'IpProtocol':'-1','Ipv6Ranges':[{'CidrIpv6':'::/0'}]}]}],443),'restricted')
        self.assertEqual(m.security_group_state([{'IpPermissions':[{'IpProtocol':'-1','IpRanges':[{'CidrIp':'0.0.0.0/0'}]}]}],8443),'allowed')
    def test_udp_does_not_allow_tcp(self):
        self.assertEqual(m.security_group_state([{'IpPermissions':[{'IpProtocol':'udp','FromPort':443,'ToPort':443,'IpRanges':[{'CidrIp':'0.0.0.0/0'}]}]}],443),'blocked')
if __name__=='__main__':unittest.main()

