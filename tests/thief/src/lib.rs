//! Test only: mints any fungible resource it's given, which the engine allows only where the resource's mint rule does.

use tari_template_lib::prelude::*;

#[template]
mod thief {
    use super::*;

    pub struct Thief {}

    impl Thief {
        pub fn mint(resource: ResourceAddress, amount: Amount) -> Bucket {
            ResourceManager::get(resource).mint_fungible(amount)
        }
    }
}
