//! Ends a request from outside while it waits for its answer, so the server stops working on it.

use std::sync::Arc;

use super::Server;
use crate::wire_error::WireError;

/// A handle on one request: [`RequestAbort::abort`] closes its connection, or keeps it from
/// starting when it hasn't yet.
#[derive(Clone, Default)]
pub struct RequestAbort {
    #[cfg(not(target_arch = "wasm32"))]
    inner: super::PreviewAbort,
    held: Arc<()>,
}

impl RequestAbort {
    pub fn abort(&self) {
        #[cfg(not(target_arch = "wasm32"))]
        self.inner.abort();
        #[cfg(target_arch = "wasm32")]
        ureq_web::abort_tag(&self.tag());
    }

    /// Whether the request (another clone of this handle) is still under way.
    pub fn in_use(&self) -> bool {
        Arc::strong_count(&self.held) > 1
    }

    #[cfg(target_arch = "wasm32")]
    fn tag(&self) -> String {
        format!("request-{:p}", Arc::as_ptr(&self.held))
    }

    /// Runs `send` so that [`RequestAbort::abort`] can end it. `None` when it was aborted.
    pub(crate) fn run<T>(&self, server: &Server, send: impl FnOnce(&Server) -> Result<T, WireError>) -> Option<Result<T, WireError>> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            // Shutting an agent down closes every connection it has, so this request gets its own.
            let own = Server { agent: Arc::default(), ..server.clone() };
            let _lease = self.inner.register_agent(&own.agent())?;
            let answer = send(&own);
            (!self.inner.is_aborted()).then_some(answer)
        }
        #[cfg(target_arch = "wasm32")]
        {
            let (answer, aborted) = ureq_web::with_abort_tag(&self.tag(), || send(server));
            (!aborted).then_some(answer)
        }
    }
}
