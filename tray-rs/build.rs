fn main() {
    println!("cargo:rerun-if-changed=assets/branding/vortex-app-icon.ico");
    #[cfg(windows)]
    {
        let mut resource = winresource::WindowsResource::new();
        resource.set_icon("assets/branding/vortex-app-icon.ico");
        resource.compile().expect("embed Vortex Windows executable icon");
    }
}
