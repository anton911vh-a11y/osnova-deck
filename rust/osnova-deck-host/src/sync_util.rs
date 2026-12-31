use std::sync::{Mutex, MutexGuard};

/// Locks a `std::sync::Mutex` and recovers the guard if a previous holder panicked,
/// so one failed handler cannot take the whole daemon down through lock poisoning.
pub(crate) trait LockExt<T> {
    fn lock_safe(&self) -> MutexGuard<'_, T>;
}

impl<T> LockExt<T> for Mutex<T> {
    fn lock_safe(&self) -> MutexGuard<'_, T> {
        self.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}
