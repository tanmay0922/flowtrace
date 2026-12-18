from django.urls import path, re_path, include
from rest_framework.routers import DefaultRouter
from . import views

router = DefaultRouter()
router.register(r"products", views.ProductViewSet)
router.register(r"order-history", views.OrderReadOnly, basename="order-history")

urlpatterns = [
    path("", include(router.urls)),
    path("orders/", views.OrderList.as_view()),
    re_path(r"^stats/(?P<year>[0-9]{4})/$", views.stats),
]
