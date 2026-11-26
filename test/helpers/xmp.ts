// Synthetic XMP packets for tests (fictional names and places only).

export function xmpPacket(body: string, extraNs = ''): string {
  return `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  ${body.replace('__NS__', extraNs)}
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
}

/** A rich packet: GPS, creator, place, people tags, history, IDs and serials. */
export function richXmp(): string {
  return xmpPacket(`<rdf:Description rdf:about=""
    xmlns:exif="http://ns.adobe.com/exif/1.0/"
    xmlns:aux="http://ns.adobe.com/exif/1.0/aux/"
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
    xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
    xmlns:mwg-rs="http://www.metadataworkinggroup.com/schemas/regions/"
    xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"
    exif:GPSLatitude="51,30.123N"
    exif:GPSLongitude="0,7.456W"
    exif:GPSAltitude="1500/100"
    aux:SerialNumber="XMP-SERIAL-99"
    xmp:CreatorTool="Example Photo Editor 5"
    xmp:CreateDate="2026-11-20T10:11:12"
    xmpMM:DocumentID="xmp.did:abc123"
    photoshop:City="Exampleville">
   <dc:creator><rdf:Seq><rdf:li>Sam Sample</rdf:li></rdf:Seq></dc:creator>
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">Birthday at home</rdf:li></rdf:Alt></dc:title>
   <dc:subject><rdf:Bag><rdf:li>family</rdf:li><rdf:li>party</rdf:li></rdf:Bag></dc:subject>
   <xmpMM:History><rdf:Seq>
     <rdf:li stEvt:action="saved" stEvt:softwareAgent="Example Photo Editor 5" stEvt:when="2026-11-20T10:15:00"/>
     <rdf:li rdf:parseType="Resource"><stEvt:action>saved</stEvt:action><stEvt:softwareAgent>Other Tool 1</stEvt:softwareAgent></rdf:li>
   </rdf:Seq></xmpMM:History>
   <mwg-rs:Regions rdf:parseType="Resource"><mwg-rs:RegionList><rdf:Bag>
     <rdf:li rdf:parseType="Resource"><mwg-rs:Name>Jordan Placeholder</mwg-rs:Name><mwg-rs:Type>Face</mwg-rs:Type></rdf:li>
   </rdf:Bag></mwg-rs:RegionList></mwg-rs:Regions>
   <Iptc4xmpExt:LocationCreated><rdf:Bag><rdf:li rdf:parseType="Resource">
     <Iptc4xmpExt:City>Sample City</Iptc4xmpExt:City><Iptc4xmpExt:CountryName>Testland</Iptc4xmpExt:CountryName>
   </rdf:li></rdf:Bag></Iptc4xmpExt:LocationCreated>
  </rdf:Description>`);
}

export function motionPhotoXmp(): string {
  return xmpPacket(`<rdf:Description rdf:about=""
    xmlns:GCamera="http://ns.google.com/photos/1.0/camera/"
    GCamera:MotionPhoto="1" GCamera:MotionPhotoVersion="1"/>`);
}

export function depthXmp(): string {
  return xmpPacket(`<rdf:Description rdf:about=""
    xmlns:GDepth="http://ns.google.com/photos/1.0/depthmap/"
    xmlns:GImage="http://ns.google.com/photos/1.0/image/"
    GDepth:Format="RangeInverse" GDepth:Mime="image/jpeg" GImage:Mime="image/jpeg"/>`);
}
