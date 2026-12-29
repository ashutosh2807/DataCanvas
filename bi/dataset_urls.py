from django.urls import path

from . import dataset_views as views

app_name = "datasets"
urlpatterns = [
    path("", views.library, name="library"),
    path("read/", views.read, name="read"),
    path("columns/", views.columns, name="columns"),
    path("<uuid:dataset_id>/", views.dataset, name="dataset"),
    path("<uuid:dataset_id>/refresh/", views.refresh, name="refresh"),
    path("<uuid:dataset_id>/access/", views.access, name="access"),
]
