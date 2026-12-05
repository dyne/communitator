/** Checked operation result presentation; it cannot sign or publish. */
const PublishResults = ({ results, applying, onRetry, onReset }) => <section className={`result-box result-${results.status}`} aria-labelledby="result-title">
  <h3 id="result-title">{results.status === 'complete' ? 'Template applied successfully' : results.status === 'partial' ? 'Template partially applied' : results.status === 'cancelled' ? 'Template application cancelled' : 'Template was not applied'}</h3>
  {results.events.map(({ event, signer, results: relayResults }) => {
    const accepted = relayResults.filter(({ status }) => status === 'accepted').length;
    const signed = signer?.status === 'signed';
    return <div key={event.id ?? event.kind} className={signed && accepted ? 'event-result accepted' : 'event-result rejected'}>
      <strong>Kind {event.kind}</strong>
      <p>Signer: {signed ? 'Signed.' : signer?.status === 'rejected' ? 'Rejected.' : signer?.status === 'cancelled' ? 'Cancelled.' : 'Not requested.'}{signer?.error && ` ${signer.error}`}</p>
      {signed && <p>Accepted by {accepted} of {relayResults.length} destinations.</p>}
      {relayResults.length > 0 && <details className="relay-outcomes" open>
        <summary>Destination results for kind {event.kind}</summary>
        <ul>
          {relayResults.map(({ url, status, error, blast, template }) => {
            const provenance = [blast && 'configured blast', template && 'reviewed template'].filter(Boolean).join(' + ');
            return <li key={url}><code>{url}</code>{provenance && ` (${provenance})`} — <span>{status}</span>{error && ` — ${error}`}</li>;
          })}
        </ul>
      </details>}
    </div>;
  })}
  {results.status !== 'complete' && results.status !== 'cancelled' && results.retry && <button type="button" onClick={onRetry} className="btn-secondary" disabled={applying}>Retry failed destinations</button>}
  {' '}<button type="button" onClick={onReset} className="btn-secondary">Review again</button>
</section>;
export default PublishResults;
