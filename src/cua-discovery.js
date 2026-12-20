// Presentation only: never rewrite a native selector or authorization identity.
export function describeCuaDiscovery(rows, source) {
  const seen=new Map(), out=[];
  for (const row of rows) {
    const {aliases:_untrustedAliases,...rest}=row;
    const record={...rest,discoverySource:source};
    const label=source==='live'?record.name:record.displayName;
    const hasIdentity=typeof record.identity==='string' && record.identity.length>0;
    const hasPid=Number.isSafeInteger(record.pid) && record.pid>0;
    const identifiable=typeof record.id==='string' && record.id.length>0 &&
      (hasIdentity || record.identity===null && hasPid) &&
      typeof record.isRunning==='boolean' && (record.pid===undefined || hasPid) &&
      (record.bundleId===undefined || typeof record.bundleId==='string');
    if (identifiable) {
      // Matching a name, process id or executable name never relates two different IDs.
      // Same id but different instance evidence remains distinct and may require a user choice.
      const key=JSON.stringify([record.id,record.identity,record.isRunning,record.pid??null,record.bundleId??null]);
      const first=seen.get(key);
      if (first) {
        const firstLabel=source==='live'?first.name:first.displayName;
        if (typeof label==='string' && label.length>0 && label!==firstLabel &&
            !first.aliases?.includes(label)) (first.aliases??=[]).push(label);
        continue;
      }
      seen.set(key,record);
    }
    out.push(record);
  }
  return out;
}
