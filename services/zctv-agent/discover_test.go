package main

import (
	"net"
	"testing"
)

// A ProbeMatches as ONVIF cameras send it (namespaces vary by vendor; only local names matter).
const sampleMatch = `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope" xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery">
<SOAP-ENV:Header><wsa:RelatesTo>uuid:x</wsa:RelatesTo></SOAP-ENV:Header>
<SOAP-ENV:Body><d:ProbeMatches><d:ProbeMatch>
<wsa:EndpointReference><wsa:Address>urn:uuid:5f5a69c2-e0ae-504f-829b-00ab4c0a1b2c</wsa:Address></wsa:EndpointReference>
<d:Types>dn:NetworkVideoTransmitter</d:Types>
<d:Scopes>onvif://www.onvif.org/type/video_encoder onvif://www.onvif.org/name/VIP-1230-D-G3 onvif://www.onvif.org/hardware/VIP-1230-D-G3 onvif://www.onvif.org/location/country/brasil onvif://www.onvif.org/MAC/48:51:CF:00:00:01</d:Scopes>
<d:XAddrs>http://[fe80::1]/onvif/device_service http://192.0.2.7/onvif/device_service</d:XAddrs>
<d:MetadataVersion>1</d:MetadataVersion>
</d:ProbeMatch></d:ProbeMatches></SOAP-ENV:Body></SOAP-ENV:Envelope>`

func TestParseMatch(t *testing.T) {
	got := parseMatch([]byte(sampleMatch), net.ParseIP("192.0.2.99"))
	if len(got) != 1 {
		t.Fatalf("got %d matches", len(got))
	}
	f := got[0]
	if f.IP != "192.0.2.7" || f.Hardware != "VIP-1230-D-G3" || f.Name != "VIP-1230-D-G3" || f.MAC != "48:51:cf:00:00:01" || f.Location != "country/brasil" {
		t.Fatalf("%+v", f)
	}
	if f.URN != "urn:uuid:5f5a69c2-e0ae-504f-829b-00ab4c0a1b2c" || len(f.XAddrs) != 2 {
		t.Fatalf("%+v", f)
	}
	// no IPv4 XAddr: the sender's address
	if g := parseMatch([]byte(`<E><Body><ProbeMatches><ProbeMatch><XAddrs>http://cam.local/onvif</XAddrs></ProbeMatch></ProbeMatches></Body></E>`), net.ParseIP("192.0.2.8")); len(g) != 1 || g[0].IP != "192.0.2.8" {
		t.Fatalf("%+v", g)
	}
	if parseMatch([]byte("not xml"), nil) != nil {
		t.Fatal("garbage parsed")
	}
}

func TestParseKvAndGateway(t *testing.T) {
	kv := parseKv("table.Encode[0].ExtraFormat[0].VideoEnable=false\r\ndeviceType=VIP-1230-D-G3\r\n")
	if kv["Encode[0].ExtraFormat[0].VideoEnable"] != "false" || kv["deviceType"] != "VIP-1230-D-G3" {
		t.Fatalf("%v", kv)
	}
	if g := gatewayOf("ztv1_0198111122223333444455556666cccc_se_cret"); g != "0198111122223333444455556666cccc" {
		t.Fatal(g)
	}
}
