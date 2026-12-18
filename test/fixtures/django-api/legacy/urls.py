from django.urls import path
from shop import views

# Forgotten: nothing includes this module.
urlpatterns = [
    path("old-orders/", views.OrderList.as_view()),
]
