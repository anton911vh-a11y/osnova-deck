use std::sync::{Mutex, MutexGuard};

/// Locks a `std::sync::Mutex` and recovers the guard if a previous holder panicked,
/// so one failed request handler cannot make every later request panic on a poisoned lock.
pub(crate) trait LockExt<T> {
    fn lock_safe(&self) -> MutexGuard<'_, T>;
}

impl<T> LockExt<T> for Mutex<T> {
    fn lock_safe(&self) -> MutexGuard<'_, T> {
        self.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}
