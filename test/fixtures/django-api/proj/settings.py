INSTALLED_APPS = ["rest_framework", "dj_rest_auth", "shop"]
ROOT_URLCONF = "proj.urls"
AUTH_USER_MODEL = "shop.Customer"
REST_FRAMEWORK = {
    "DEFAULT_PERMISSION_CLASSES": ["rest_framework.permissions.IsAuthenticated"],
}
